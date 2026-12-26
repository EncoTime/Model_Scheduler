import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createZipBuffer,
  createZipFromDirectory,
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_TOTAL_BYTES,
  extractZipBuffer,
  extractZipFile,
} from '../src/server/zip-util.mjs';

test('zip-util round-trips directories with nested & Unicode files cleanly', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-test-'));
  try {
    const srcDir = join(work, 'src');
    const outDir = join(work, 'out');
    const zipPath = join(work, 'bundle.zip');
    await mkdir(join(srcDir, 'nested', 'sub'), { recursive: true });
    await writeFile(join(srcDir, 'plugin.json'), JSON.stringify({ name: 'model-scheduler' }), 'utf8');
    await writeFile(join(srcDir, 'nested', 'sub', '中文文档.txt'), '你好 Model Scheduler 🚀\n'.repeat(200), 'utf8');
    await writeFile(join(srcDir, 'empty.txt'), '', 'utf8');

    await createZipFromDirectory(srcDir, zipPath);
    const res = await extractZipFile(zipPath, outDir);

    assert.equal(res.extractedFiles.length, 3);
    assert.equal(await readFile(join(outDir, 'plugin.json'), 'utf8'), JSON.stringify({ name: 'model-scheduler' }));
    assert.equal(
      await readFile(join(outDir, 'nested', 'sub', '中文文档.txt'), 'utf8'),
      '你好 Model Scheduler 🚀\n'.repeat(200),
    );
    assert.equal(await readFile(join(outDir, 'empty.txt'), 'utf8'), '');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('zip-util strictly blocks Zip-Slip traversal, absolute paths, symlinks, and zip bombs', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-sec-'));
  try {
    const dest = join(work, 'dest');

    // 1. Path traversal (../)
    const traversalZip = createZipBuffer([{ name: '../escaped.txt', data: Buffer.from('evil') }]);
    await assert.rejects(() => extractZipBuffer(traversalZip, dest), /path traversal|Zip-Slip/iu);

    // 2. Absolute POSIX & Windows paths
    const absPosix = createZipBuffer([{ name: '/etc/evil.txt', data: Buffer.from('evil') }]);
    await assert.rejects(() => extractZipBuffer(absPosix, dest), /absolute path/iu);

    const absWin = createZipBuffer([{ name: 'C:/Windows/evil.txt', data: Buffer.from('evil') }]);
    await assert.rejects(() => extractZipBuffer(absWin, dest), /absolute path/iu);

    // 3. UNIX symlink entry (patch external file attributes in central directory to 0o120777)
    const symZip = Buffer.from(createZipBuffer([{ name: 'link.txt', data: Buffer.from('/etc/passwd') }]));
    const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    const cOff = symZip.indexOf(centralSig);
    assert.ok(cOff > 0);
    symZip.writeUInt32LE((0o120777 << 16) >>> 0, cOff + 38);
    await assert.rejects(() => extractZipBuffer(symZip, dest), /symlink/iu);

    // 4. Zip-bomb size limit
    const bigZip = createZipBuffer([{ name: 'big.bin', data: Buffer.alloc(4096, 0x41) }]);
    await assert.rejects(() => extractZipBuffer(bigZip, dest, { maxTotalBytes: 1024 }), /maxOutputLength|uncompressed size/iu);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('zip-util rejects duplicate normalized and case-colliding destination entries', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-dup-'));
  try {
    const normalizedDup = createZipBuffer([
      { name: 'a.txt', data: Buffer.from('first') },
      { name: './a.txt', data: Buffer.from('second') },
    ]);
    await assert.rejects(
      () => extractZipBuffer(normalizedDup, join(work, 'out-normalized')),
      /Duplicate ZIP archive entry/iu,
    );

    const caseCollision = createZipBuffer([
      { name: 'Dir/File.txt', data: Buffer.from('upper') },
      { name: 'dir/file.txt', data: Buffer.from('lower') },
    ]);
    await assert.rejects(
      () => extractZipBuffer(caseCollision, join(work, 'out-case')),
      /Duplicate ZIP archive entry/iu,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('zip-util createZipBuffer enforces entry-count, total-size, and ZIP32 structural limits', () => {
  // Shared defaults match updater.mjs extraction bounds
  assert.equal(DEFAULT_MAX_ZIP_ENTRIES, 2000);
  assert.equal(DEFAULT_MAX_ZIP_TOTAL_BYTES, 50 * 1024 * 1024);

  // 1. entries.length > maxEntries
  assert.throws(
    () =>
      createZipBuffer(
        [
          { name: 'a.txt', data: Buffer.from('x') },
          { name: 'b.txt', data: Buffer.from('y') },
        ],
        { maxEntries: 1 },
      ),
    /exceeds maximum allowed entries \(1\)/iu,
  );

  // 2. ZIP32 hard cap: more than 0xffff entries is always invalid (EOCD UInt16LE field)
  const tooManyEntries = Array.from({ length: 0x1_0000 }, (_, i) => ({ name: `f${i}.txt`, data: '' }));
  assert.throws(() => createZipBuffer(tooManyEntries), /ZIP32 limit of 65535 entries/iu);

  // 3. total uncompressed bytes tracked against maxTotalBytes
  assert.throws(
    () =>
      createZipBuffer(
        [
          { name: 'a.bin', data: Buffer.alloc(600, 0x41) },
          { name: 'b.bin', data: Buffer.alloc(600, 0x42) },
        ],
        { maxTotalBytes: 1000 },
      ),
    /exceeds maximum allowed total uncompressed size \(1000 bytes\)/iu,
  );

  // 4. Exactly at the limits still succeeds
  const atLimit = createZipBuffer(
    [
      { name: 'a.txt', data: Buffer.alloc(100, 0x43) },
      { name: 'd/', isDir: true },
    ],
    { maxEntries: 2, maxTotalBytes: 100 },
  );
  assert.ok(atLimit.length > 0);
});

test('zip-util createZipFromDirectory forwards limits and extractZipBuffer rejects central directory overlapping EOCD', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-eocd-'));
  try {
    // 1. createZipFromDirectory forwards options to createZipBuffer
    const src = join(work, 'src');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'one.txt'), '1', 'utf8');
    await writeFile(join(src, 'two.txt'), '2', 'utf8');
    await assert.rejects(
      () => createZipFromDirectory(src, join(work, 'too-many.zip'), { maxEntries: 1 }),
      /exceeds maximum allowed entries/iu,
    );
    await createZipFromDirectory(src, join(work, 'ok.zip'), { maxEntries: 2 });
    const okExtract = await extractZipBuffer(await readFile(join(work, 'ok.zip')), join(work, 'out-ok'));
    assert.equal(okExtract.extractedFiles.length, 2);

    // 2. Craft a central directory whose declared end (centralOffset + centralSize) overlaps the
    //    EOCD record: it still fits inside the buffer (legacy `> buf.length` check accepted it)
    //    but must be rejected against `eocdOffset`.
    const good = createZipBuffer([{ name: 'a.txt', data: Buffer.from('hello') }]);
    const eocdOffset = good.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocdOffset > 0);
    const crafted = Buffer.from(good);
    const centralSize = crafted.readUInt32LE(eocdOffset + 12);
    assert.equal(crafted.readUInt32LE(eocdOffset + 16) + centralSize, eocdOffset);
    crafted.writeUInt32LE(centralSize + 22, eocdOffset + 12); // +22 = EOCD record size
    assert.ok(crafted.readUInt32LE(eocdOffset + 16) + (centralSize + 22) <= crafted.length);
    await assert.rejects(
      () => extractZipBuffer(crafted, join(work, 'out-overlap')),
      /central directory is truncated or corrupt/iu,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('zip-util rejects Windows trailing space/dot names and reserved device names with trailing space', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-win-trailing-'));
  try {
    await assert.rejects(
      () => extractZipBuffer(createZipBuffer([{ name: 'CON ', data: Buffer.from('x') }]), join(work, 'out1')),
      /trailing space\/dot|reserved Windows/iu,
    );
    await assert.rejects(
      () =>
        extractZipBuffer(
          createZipBuffer([
            { name: 'plugin.json', data: Buffer.from('a') },
            { name: 'plugin.json.', data: Buffer.from('b') },
          ]),
          join(work, 'out2'),
        ),
      /trailing space\/dot|Duplicate ZIP/iu,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Round 8 zip-util: rejects local/CD mismatch, CON .txt, COM¹, control chars, sub/../, and file-vs-dir collisions', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-zip-r8-'));
  try {
    const z1 = createZipBuffer([{ name: 'good.txt', data: Buffer.from('hello') }]);
    const patched = Buffer.from(z1);
    Buffer.from('evil.txt').copy(patched, 30);
    await assert.rejects(() => extractZipBuffer(patched, join(work, 'out-mismatch')), /filename mismatch/iu);

    await assert.rejects(
      () => extractZipBuffer(createZipBuffer([{ name: 'CON .txt', data: Buffer.from('x') }]), join(work, 'out-con')),
      /reserved Windows device name/iu,
    );
    await assert.rejects(
      () => extractZipBuffer(createZipBuffer([{ name: 'COM\u00b9.txt', data: Buffer.from('x') }]), join(work, 'out-sup')),
      /reserved Windows device name/iu,
    );
    await assert.rejects(
      () => extractZipBuffer(createZipBuffer([{ name: 'bad\x07.txt', data: Buffer.from('x') }]), join(work, 'out-ctrl')),
      /Unsafe archive entry name/iu,
    );
    await assert.rejects(
      () => extractZipBuffer(createZipBuffer([{ name: 'sub/../plugin.json', data: Buffer.from('{}') }]), join(work, 'out-dotdot')),
      /path traversal/iu,
    );
    await assert.rejects(
      () =>
        extractZipBuffer(
          createZipBuffer([
            { name: 'foo', data: Buffer.from('file') },
            { name: 'foo/bar.txt', data: Buffer.from('nested') },
          ]),
          join(work, 'out-collision'),
        ),
      /collision/iu,
    );
    await assert.rejects(
      () =>
        extractZipBuffer(
          createZipBuffer([
            { name: 'foo/bar.txt', data: Buffer.from('nested') },
            { name: 'foo', data: Buffer.from('file') },
          ]),
          join(work, 'out-collision-rev'),
        ),
      /collision/iu,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
