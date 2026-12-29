/**
 * Zero-dependency, cross-platform (macOS / Windows / Linux) PKZIP writer & safe extractor
 * built strictly on Node.js standard `node:zlib`.
 * - Eliminates runtime/build reliance on external `zip`, `unzip`, or `powershell.exe`.
 * - Enforces strict Zip-Slip protection: rejects `..` traversal, absolute paths, drive letters,
 *   UNIX symlink entries (0o120000), excessive entry count, and zip-bomb uncompressed limits.
 */

import { lstatSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

/** Shared extraction/creation bound: maximum entry count per archive (mirrored by updater.mjs extraction). */
export const DEFAULT_MAX_ZIP_ENTRIES = 2000;
/** Shared extraction/creation bound: maximum total uncompressed bytes per archive. */
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const DETERMINISTIC_ZIP_MTIME = new Date('1985-10-26T08:15:00Z');

function toDosTimeDate(date = DETERMINISTIC_ZIP_MTIME) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2);
  return { dosTime, dosDate };
}

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\s*\.|$)/iu;

function sanitizeArchiveEntryPath(rawName) {
  const name = String(rawName ?? '');
  if (!name || /[\x00-\x1f\x7f<>|?*"]/u.test(name)) {
    throw new Error(`Unsafe archive entry name: "${name}"`);
  }
  const normalizedSlash = name.replace(/\\/gu, '/');
  if (normalizedSlash.startsWith('/') || /^[a-zA-Z]:/u.test(normalizedSlash)) {
    throw new Error(`Archive entry uses absolute path: "${name}"`);
  }
  if (name.includes(':')) {
    throw new Error(`Unsafe archive entry name: "${name}"`);
  }
  if (normalizedSlash.split('/').some((seg) => seg === '..')) {
    throw new Error(`Archive entry attempts path traversal: "${name}"`);
  }
  const clean = posix.normalize(normalizedSlash).replace(/^\/+/u, '');
  const stripped = clean.replace(/\/+$/u, '');
  const segments = stripped.split('/').filter(Boolean);
  if (
    !stripped ||
    stripped === '.' ||
    stripped === '..' ||
    clean.startsWith('../') ||
    segments.includes('..') ||
    segments.includes('.')
  ) {
    throw new Error(`Archive entry attempts path traversal: "${name}"`);
  }
  if (segments.some((seg) => /[. ]$/u.test(seg) || WINDOWS_RESERVED_SEGMENT_RE.test(seg.replace(/[. ]+$/u, '')))) {
    throw new Error(`Archive entry uses unsafe trailing space/dot or reserved Windows device name: "${name}"`);
  }
  return { clean, isDir: normalizedSlash.endsWith('/') };
}

async function collectFilesRecursive(rootDir, currentDir, out = []) {
  const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    const rel = relative(rootDir, fullPath).split(sep).join('/');
    if (entry.isDirectory()) {
      out.push({ rel: `${rel}/`, isDir: true, fullPath });
      await collectFilesRecursive(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      out.push({ rel, isDir: false, fullPath });
    }
  }
  return out;
}

/**
 * Create a standard PKZIP buffer from a list of `{ name, data, isDir, mtime }` entries.
 * Enforces ZIP32 limits (entry count, uncompressed total, 4 GiB offset/central-directory ceilings).
 */
export function createZipBuffer(entries = [], { maxEntries = 0xffff, maxTotalBytes = Infinity } = {}) {
  const entryList = Array.isArray(entries) ? entries : [];
  if (entryList.length > 0xffff) {
    throw new Error(`ZIP archive exceeds the ZIP32 limit of 65535 entries (${entryList.length} requested).`);
  }
  if (entryList.length > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum allowed entries (${maxEntries}).`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let totalUncompressed = 0;

  for (const item of entryList) {
    const isDir = Boolean(item.isDir || String(item.name).endsWith('/'));
    const entryName = isDir
      ? String(item.name).replace(/\\/gu, '/').replace(/\/?$/u, '/')
      : String(item.name).replace(/\\/gu, '/');
    const nameBuf = Buffer.from(entryName, 'utf8');
    if (nameBuf.length > 0xffff) {
      throw new Error(`ZIP entry filename exceeds 65535 bytes: ${entryName.slice(0, 80)}`);
    }
    const rawBuf = isDir ? Buffer.alloc(0) : Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data ?? '');
    totalUncompressed += rawBuf.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(
        `ZIP archive exceeds maximum allowed total uncompressed size (${maxTotalBytes} bytes) at entry "${entryName}".`,
      );
    }
    const checksum = crc32(rawBuf);
    const { dosTime, dosDate } = toDosTimeDate(
      item.mtime instanceof Date ? item.mtime : DETERMINISTIC_ZIP_MTIME,
    );

    let method = 0; // stored
    let compBuf = rawBuf;
    if (!isDir && rawBuf.length > 0) {
      const deflated = deflateRawSync(rawBuf, { level: 9 });
      if (deflated.length < rawBuf.length) {
        method = 8; // deflate
        compBuf = deflated;
      }
    }

    const flags = 0x0800; // UTF-8 filename flag
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compBuf);

    const filePerm = Number.isInteger(item.mode) ? item.mode & 0o777 : 0o644;
    const safeFileMode = (filePerm & 0o111) !== 0 ? 0o100755 : 0o100644;
    const extAttr = isDir ? (0o040755 << 16) | 0x10 : (safeFileMode << 16) >>> 0;
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (UNIX)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(extAttr >>> 0, 38);
    centralHeader.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
    if (offset > 0xffffffff) {
      throw new Error(`ZIP archive exceeds the ZIP32 4 GiB offset limit at entry "${entryName}".`);
    }
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  if (centralSize > 0xffffffff) {
    throw new Error('ZIP archive exceeds the ZIP32 4 GiB central directory size limit.');
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryList.length, 8);
  eocd.writeUInt16LE(entryList.length, 10);
  eocd.writeUInt32LE(centralSize >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Recursively zip a directory into `zipPath` with flat relative paths (no top-level wrapper folder).
 */
export async function createZipFromDirectory(sourceDir, zipPath, options = {}) {
  const collected = await collectFilesRecursive(sourceDir, sourceDir);
  const entries = new Array(collected.length);
  const CONCURRENCY = 16;
  for (let i = 0; i < collected.length; i += CONCURRENCY) {
    const slice = collected.slice(i, i + CONCURRENCY);
    await Promise.all(
      slice.map(async (item, offsetIdx) => {
        const st = await stat(item.fullPath);
        if (item.isDir) {
          entries[i + offsetIdx] = { name: item.rel, isDir: true, mtime: DETERMINISTIC_ZIP_MTIME };
        } else {
          const data = await readFile(item.fullPath);
          entries[i + offsetIdx] = { name: item.rel, data, isDir: false, mtime: DETERMINISTIC_ZIP_MTIME, mode: st.mode };
        }
      }),
    );
  }
  const zipBuf = createZipBuffer(entries, options);
  await mkdir(dirname(zipPath), { recursive: true });
  await writeFile(zipPath, zipBuf);
  return zipBuf;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  throw new Error('Invalid ZIP archive: End of Central Directory not found.');
}

/**
 * Safely extract a ZIP buffer into `destDir`, rejecting Zip-Slip traversal, symlinks,
 * CRC mismatches, unsupported methods, and zip-bomb sizes.
 */
export async function extractZipBuffer(
  zipBuf,
  destDir,
  { maxEntries = DEFAULT_MAX_ZIP_ENTRIES, maxTotalBytes = DEFAULT_MAX_ZIP_TOTAL_BYTES } = {},
) {
  const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
  const eocdOffset = findEocdOffset(buf);
  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== entryCount) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported.');
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum allowed entries (${maxEntries}).`);
  }
  // Reject a corrupt central directory that claims to overlap the End Of Central Directory record.
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('ZIP archive central directory is truncated or corrupt.');
  }

  const absDest = resolve(destDir);
  await mkdir(absDest, { recursive: true });

  const extractedFiles = [];
  const seenDestinations = new Map();
  const seenFiles = new Map();
  const seenDirs = new Map();
  let totalBytes = 0;
  let cursor = centralOffset;
  const centralEnd = centralOffset + centralSize;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > centralEnd || buf.readUInt32LE(cursor) !== SIG_CENTRAL) {
      throw new Error('Corrupt ZIP central directory header.');
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);

    if ((flags & 0x0001) !== 0) {
      throw new Error('Encrypted ZIP entries are not supported.');
    }

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > centralEnd) throw new Error('Corrupt ZIP entry name.');
    const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const rawName = buf.subarray(cursor + 46, nameEnd).toString(encoding);
    cursor = nameEnd + extraLen + commentLen;
    if (cursor > centralEnd) throw new Error('Corrupt ZIP central directory bounds.');

    // Reject symlinks (0o120000) and any non-regular/non-directory POSIX file types (FIFOs, sockets, device nodes)
    // regardless of hostOs tag so crafted ZIP headers cannot spoof hostOs=0 with UNIX symlink attributes.
    const hostOs = versionMadeBy >> 8;
    const unixAttrs = extAttr >>> 16;
    const unixMode = unixAttrs & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP archive contains disallowed symlink entry: "${rawName}"`);
    }
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new Error(`ZIP archive contains unsupported special file entry: "${rawName}"`);
    }

    const { clean, isDir: slashDir } = sanitizeArchiveEntryPath(rawName);
    const destinationKey = clean
      .replace(/\/+$/u, '')
      .split('/')
      .map((seg) => seg.replace(/[. ]+$/u, ''))
      .join('/')
      .normalize('NFC')
      .toLowerCase();
    if (seenDestinations.has(destinationKey)) {
      throw new Error(
        `Duplicate ZIP archive entry target: "${rawName}" conflicts with "${seenDestinations.get(destinationKey)}".`,
      );
    }
    const isDir = slashDir || unixMode === 0o040000 || ((extAttr & 0x10) !== 0 && uncompSize === 0);
    // Reject file-vs-directory ancestor/descendant collisions before touching disk
    const keyParts = destinationKey.split('/');
    for (let p = 1; p < keyParts.length; p++) {
      const prefix = keyParts.slice(0, p).join('/');
      if (seenFiles.has(prefix)) {
        throw new Error(`ZIP archive entry collision: "${rawName}" conflicts with file "${seenFiles.get(prefix)}".`);
      }
      if (!seenDirs.has(prefix)) {
        seenDirs.set(prefix, rawName);
      }
    }
    if (isDir) {
      if (seenFiles.has(destinationKey)) {
        throw new Error(`ZIP archive entry collision: directory "${rawName}" conflicts with file "${seenFiles.get(destinationKey)}".`);
      }
      seenDirs.set(destinationKey, rawName);
    } else {
      if (seenDirs.has(destinationKey)) {
        throw new Error(`ZIP archive entry collision: file "${rawName}" conflicts with directory "${seenDirs.get(destinationKey)}".`);
      }
      seenFiles.set(destinationKey, rawName);
    }
    seenDestinations.set(destinationKey, rawName);
    const targetPath = resolve(absDest, clean.split('/').join(sep));
    const relCheck = relative(absDest, targetPath);
    if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
      throw new Error(`Zip-Slip blocked for entry: "${rawName}"`);
    }
    const relParts = relCheck.split(sep).filter(Boolean);
    let walkPath = absDest;
    for (const part of relParts) {
      walkPath = join(walkPath, part);
      try {
        if (lstatSync(walkPath).isSymbolicLink()) {
          throw new Error(`Refusing to extract ZIP entry through symlink: "${rawName}"`);
        }
      } catch (err) {
        if (err?.code === 'ENOENT') break;
        throw err;
      }
    }

    if (isDir) {
      await mkdir(targetPath, { recursive: true });
      continue;
    }

    if (localOffset + 30 > centralOffset || buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new Error(`Corrupt ZIP local file header for "${clean}".`);
    }
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompSize = buf.readUInt32LE(localOffset + 18);
    const localUncompSize = buf.readUInt32LE(localOffset + 22);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    if ((localFlags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP local header is not supported for "${clean}".`);
    }
    if (localMethod !== method) {
      throw new Error(`ZIP local/central compression method mismatch for "${clean}".`);
    }
    const localNameStart = localOffset + 30;
    const localNameEnd = localNameStart + localNameLen;
    if (localNameEnd > centralOffset) {
      throw new Error(`Corrupt ZIP local entry name for "${clean}".`);
    }
    const localEncoding = (localFlags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const localName = buf.subarray(localNameStart, localNameEnd).toString(localEncoding);
    if (localName !== rawName) {
      throw new Error(`ZIP local/central filename mismatch for "${clean}".`);
    }
    const dataStart = localNameEnd + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > centralOffset) {
      throw new Error(`Truncated or overlapping ZIP entry data for "${clean}".`);
    }
    if ((localFlags & 0x0008) === 0) {
      if (localCrc !== expectedCrc || localCompSize !== compSize || localUncompSize !== uncompSize) {
        throw new Error(`ZIP local/central header metadata mismatch for "${clean}".`);
      }
    }

    const remainingBudget = Math.max(0, maxTotalBytes - totalBytes);
    if (uncompSize > remainingBudget) {
      throw new Error(`ZIP archive exceeds maximum allowed uncompressed size (${maxTotalBytes} bytes).`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compSlice;
    } else if (method === 8) {
      try {
        data = inflateRawSync(compSlice, { maxOutputLength: Math.max(1, Math.min(uncompSize, remainingBudget)) });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`ZIP entry "${clean}" decompressed size exceeds declared uncompressed size or total limit.`);
        }
        throw err;
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for "${clean}".`);
    }

    if (data.length !== uncompSize) {
      throw new Error(`ZIP entry size mismatch for "${clean}".`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP entry CRC-32 mismatch for "${clean}".`);
    }

    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum allowed uncompressed size (${maxTotalBytes} bytes).`);
    }

    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, data);
    // Restore safe executable bit on POSIX (strip setuid/setgid/sticky bits)
    if (process.platform !== 'win32' && (hostOs === 3 || hostOs === 19)) {
      const perm = unixAttrs & 0o777;
      if ((perm & 0o111) !== 0) {
        await chmod(targetPath, 0o755).catch(() => {});
      }
    }
    extractedFiles.push(clean);
  }

  if (cursor !== centralEnd) {
    throw new Error('Corrupt ZIP central directory: trailing bytes after final entry.');
  }

  return { extractedFiles, totalBytes };
}

export async function extractZipFile(zipPath, destDir, options) {
  const buf = await readFile(zipPath);
  return extractZipBuffer(buf, destDir, options);
}
