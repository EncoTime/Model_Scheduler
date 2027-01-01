import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { appendFile, lstat, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { containsSecretFragment, expandSecretVariants, redactLocalPaths, redactWithVariants } from './redactor.mjs';
import { realpathNativeSync, stripWinExtendedPrefix } from './runners/base.mjs';

export const VALID_LOG_LEVELS = new Set(['info', 'warn', 'error']);
export const DEFAULT_LOG_LEVEL = 'info';
export const DEFAULT_LOG_RETENTION_HOURS = 72;
export const MIN_LOG_RETENTION_HOURS = 1;
export const MAX_LOG_RETENTION_HOURS = 720;
export const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB per file before rolling
const MAX_PENDING_WRITES = 2000;
const MAX_CARRY_BYTES = 256 * 1024;

const LEVEL_WEIGHT = {
  info: 10,
  warn: 20,
  error: 30,
};

const LOG_FILE_PREFIX = 'model-scheduler-';
const LOG_FILE_EXT = '.jsonl';
const PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const ROTATION_FAILURE_COOLDOWN_MS = 5_000;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const WIN_ABS_RE = /^[a-zA-Z]:[\\/]/u;
const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\s*\.|$)/iu;
const FORBIDDEN_POSIX_LOG_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/libexec',
  '/proc',
  '/sbin',
  '/sys',
  '/usr',
  '/var/db',
  '/var/root',
  '/system',
  '/library',
  '/private/etc',
  '/private/var/db',
  '/private/var/root',
]);
const FORBIDDEN_POSIX_LOG_PREFIXES = [
  '/etc/',
  '/bin/',
  '/sbin/',
  '/usr/',
  '/boot/',
  '/dev/',
  '/proc/',
  '/sys/',
  '/system/',
  '/lib/',
  '/lib32/',
  '/lib64/',
  '/libx32/',
  '/libexec/',
  '/library/',
  '/var/db/',
  '/var/root/',
  '/private/etc/',
  '/private/var/db/',
  '/private/var/root/',
];
const FORBIDDEN_WIN_LOG_PREFIXES = ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\system32'];
const FORBIDDEN_LOG_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws']);

function resolveNearestRealPath(targetPath) {
  let cur = resolve(stripWinExtendedPrefix(targetPath));
  const tail = [];
  let symlinkHops = 0;
  for (let i = 0; i < 64; i++) {
    if (existsSync(cur)) {
      try {
        const realBase = realpathNativeSync(cur);
        return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
      } catch {
        return null;
      }
    }
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        if (symlinkHops >= 16) return null;
        symlinkHops++;
        const linkTarget = stripWinExtendedPrefix(readlinkSync(cur));
        cur = resolve(dirname(cur), linkTarget);
        continue;
      }
    } catch {
      // path does not exist at this level; walk up to parent
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    const base = cur.slice(parent.length).replace(/^[\\/]+/u, '');
    if (base) tail.push(base);
    cur = parent;
  }
  return null;
}

function hasForbiddenSystemLogPath(trimmed, platform = process.platform) {
  const isWinTarget = WIN_ABS_RE.test(trimmed) || (platform === 'win32' && !trimmed.startsWith('/'));
  const rawSegments = trimmed.replace(/\\/gu, '/').split('/').filter(Boolean);
  if (rawSegments.some((seg) => {
    const clean = isWinTarget ? seg.replace(/[. ]+$/u, '') : seg;
    return clean === '..' || FORBIDDEN_LOG_SEGMENTS.has(clean.toLowerCase());
  })) {
    return true;
  }

  if (isWinTarget) {
    if (trimmed.length > 2 && trimmed.slice(2).includes(':')) return true;
    const rawWinSegs = trimmed.replace(/\//gu, '\\').split('\\').filter(Boolean);
    for (let i = 0; i < rawWinSegs.length; i++) {
      if (i === 0 && /^[a-zA-Z]:$/u.test(rawWinSegs[i])) continue;
      const stripped = rawWinSegs[i].replace(/[. ]+$/u, '');
      if (!stripped || stripped === '..' || FORBIDDEN_LOG_SEGMENTS.has(stripped.toLowerCase())) return true;
      if (WIN_RESERVED_DEVICE_RE.test(stripped)) return true;
    }
    const sanitizedForNorm = rawWinSegs
      .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/u.test(seg) ? seg : seg.replace(/[. ]+$/u, '')))
      .join('\\');
    const normalizedWin = win32.normalize(sanitizedForNorm).replace(/\\+$/u, '').toLowerCase();
    if (/^[a-z]:$/u.test(normalizedWin)) return true;
    const winSegs = normalizedWin.split('\\').filter(Boolean);
    if (winSegs.some((seg) => seg === '..' || FORBIDDEN_LOG_SEGMENTS.has(seg))) return true;
    for (const prefix of FORBIDDEN_WIN_LOG_PREFIXES) {
      if (normalizedWin === prefix || normalizedWin.startsWith(`${prefix}\\`)) return true;
    }
    const driveMatch = /^[a-z]:\\(.*)$/u.exec(normalizedWin);
    if (driveMatch && ['windows', 'program files', 'program files (x86)', 'system32'].includes(driveMatch[1].split('\\')[0])) {
      return true;
    }
  }

  if (trimmed.startsWith('/')) {
    const normalizedPosix = posix.normalize(trimmed.replace(/\\/gu, '/')).replace(/\/+$/u, '') || '/';
    const lower = normalizedPosix.toLowerCase();
    const posixSegs = lower.split('/').filter(Boolean);
    if (posixSegs.some((seg) => FORBIDDEN_LOG_SEGMENTS.has(seg))) return true;
    if (FORBIDDEN_POSIX_LOG_ROOTS.has(lower)) return true;
    for (const prefix of FORBIDDEN_POSIX_LOG_PREFIXES) {
      if (lower.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function isHostAbsoluteDir(trimmed, platform = process.platform) {
  if (platform === 'win32') return WIN_ABS_RE.test(trimmed);
  return trimmed.startsWith('/') && !trimmed.startsWith('//');
}

export function isValidLogDir(raw, { allowAnyOs = false, allowUnc = false, platform = process.platform } = {}) {
  if (raw === '' || raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = stripWinExtendedPrefix(raw.trim());
  if (!trimmed) return true;
  if (/[\r\n\0]/u.test(trimmed)) return false;
  const isUncWin = allowUnc && platform === 'win32' && /^\\\\[^\\/?*<>|"]+\\[^\\/?*<>|"]+/u.test(trimmed);
  if ((trimmed.startsWith('//') || trimmed.startsWith('\\\\')) && !isUncWin) return false;
  if (containsSecretFragment(trimmed)) {
    return false;
  }
  const isAbs = isUncWin
    ? true
    : allowAnyOs
      ? (trimmed.startsWith('/') && !trimmed.startsWith('//')) || WIN_ABS_RE.test(trimmed)
      : platform === 'win32'
        ? WIN_ABS_RE.test(trimmed)
        : trimmed.startsWith('/') && !trimmed.startsWith('//');
  if (!isAbs) return false;
  if (!isUncWin && hasForbiddenSystemLogPath(trimmed, platform)) return false;
  if (!isUncWin && !allowAnyOs && platform === process.platform) {
    const realTarget = resolveNearestRealPath(trimmed);
    if (!realTarget || hasForbiddenSystemLogPath(realTarget, platform)) return false;
  }
  return true;
}

export function normalizeLoggingConfig(raw, fallback = {}) {
  const base = {
    enabled: true,
    level: DEFAULT_LOG_LEVEL,
    retentionHours: DEFAULT_LOG_RETENTION_HOURS,
    dir: '',
    ...fallback,
  };
  if (!raw || typeof raw !== 'object') return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  const rawLevel = String(raw.level ?? base.level).trim().toLowerCase();
  const level = VALID_LOG_LEVELS.has(rawLevel) ? rawLevel : base.level;
  const rawHoursInput = raw.retentionHours;
  const rawHours =
    rawHoursInput === null ||
    rawHoursInput === undefined ||
    typeof rawHoursInput === 'boolean' ||
    (typeof rawHoursInput === 'string' && !rawHoursInput.trim())
      ? NaN
      : Number(rawHoursInput);
  const retentionHours = Number.isFinite(rawHours)
    ? Math.max(MIN_LOG_RETENTION_HOURS, Math.min(MAX_LOG_RETENTION_HOURS, Math.round(rawHours)))
    : base.retentionHours;
  const rawDir = typeof raw.dir === 'string' ? raw.dir.trim() : base.dir;
  const dir = isValidLogDir(rawDir) ? rawDir : base.dir;
  return { enabled, level, retentionHours, dir };
}

function formatDateTag(ms) {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatTimeCompact(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const msPart = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}${mi}${ss}-${msPart}`;
}

const MANAGED_LOG_FILE_RE =
  /^model-scheduler-\d{4}-\d{2}-\d{2}(?:\.\d+|-\d{6}-\d{3}-\d+(?:-\d+-[0-9a-f]+)?)?\.jsonl$/u;

function isManagedLogFile(name) {
  return MANAGED_LOG_FILE_RE.test(name);
}

function sliceUtf16Safe(str, maxLen) {
  if (str.length <= maxLen) return str;
  let end = maxLen;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return str.slice(0, end);
}

function sanitizeMetaWithVariants(meta, variants) {
  if (meta === undefined || meta === null) return undefined;
  try {
    const raw = JSON.stringify(meta);
    if (!raw || raw === '{}') return undefined;
    // Redact BEFORE truncating so secrets spanning the 3997-char boundary are never partially leaked.
    const cleanRaw = redactWithVariants(raw, variants);
    const cleanStr = cleanRaw.length > 4000 ? `${sliceUtf16Safe(cleanRaw, 3997)}...` : cleanRaw;
    try {
      return JSON.parse(cleanStr);
    } catch {
      return { raw: cleanStr };
    }
  } catch {
    return { raw: sliceUtf16Safe(redactWithVariants(String(meta), variants), 500) };
  }
}

export class PluginLogger {
  constructor({ defaultDir, config = {}, getSecrets = () => [], getSecretVariants = null, hostSurface = 'app', includeProfile = false } = {}) {
    this.defaultDir = defaultDir;
    this.getSecrets = typeof getSecrets === 'function' ? getSecrets : () => [];
    this.getSecretVariants = typeof getSecretVariants === 'function' ? getSecretVariants : null;
    this.hostSurface = typeof hostSurface === 'string' && hostSurface ? hostSurface : 'app';
    this.includeProfile = Boolean(includeProfile);
    this.config = normalizeLoggingConfig(config);
    this._writeQueue = Promise.resolve();
    this._lastPruneAtMs = 0;
    this._ensuredDir = '';
    this._rollSeq = 0;
    this._activeBytes = 0;
    this._activeBytesPath = '';
    this._writesSinceStat = 0;
    this._rotationCooldownUntilMs = 0;
    this._statsVersion = 0;
    this._configGeneration = 0;
    this._pendingWrites = 0;
  }

  getEffectiveDir() {
    const custom = (this.config.dir || '').trim();
    return custom || this.defaultDir;
  }

  configure(nextConfig) {
    this.config = normalizeLoggingConfig(nextConfig, this.config);
    this._lastPruneAtMs = 0;
    this._ensuredDir = '';
    this._activeBytes = 0;
    this._activeBytesPath = '';
    this._writesSinceStat = 0;
    this._rotationCooldownUntilMs = 0;
    this._configGeneration++;
    this._statsVersion++;
  }

  getStatsVersion() {
    return this._statsVersion;
  }

  async init() {
    if (!this.config.enabled) return;
    await this.rotateAndPrune();
  }

  shouldLog(level) {
    if (!this.config.enabled) return false;
    const w = LEVEL_WEIGHT[level] ?? LEVEL_WEIGHT.info;
    const minW = LEVEL_WEIGHT[this.config.level] ?? LEVEL_WEIGHT.info;
    return w >= minW;
  }

  log(level, category, event, message, meta = undefined, { nowMs = Date.now() } = {}) {
    const lvl = VALID_LOG_LEVELS.has(level) ? level : 'info';
    if (!this.shouldLog(lvl)) return;
    const cat = category === 'model' ? 'model' : 'plugin';
    const variants = this._safeGetSecretVariants();
    const cleanMsg = sliceUtf16Safe(redactWithVariants(String(message ?? ''), variants), 1200);
    const cleanMeta = sanitizeMetaWithVariants(meta, variants);
    const entry = {
      ts: new Date(nowMs).toISOString(),
      ...(this.includeProfile ? { profile: this.hostSurface } : {}),
      surface: this.hostSurface,
      level: lvl,
      category: cat,
      event: String(event || 'log'),
      msg: cleanMsg,
      ...(cleanMeta !== undefined ? { meta: cleanMeta } : {}),
    };
    const line = JSON.stringify(entry) + '\n';
    if (this._pendingWrites >= MAX_PENDING_WRITES && lvl !== 'error') {
      return;
    }
    this._statsVersion++;
    const gen = this._configGeneration;
    this._pendingWrites++;
    this._writeQueue = this._writeQueue
      .then(() => this._appendLine(line, nowMs, gen))
      .catch(() => {})
      .finally(() => {
        this._pendingWrites = Math.max(0, this._pendingWrites - 1);
      });
  }

  info(category, event, message, meta) {
    this.log('info', category, event, message, meta);
  }

  warn(category, event, message, meta) {
    this.log('warn', category, event, message, meta);
  }

  error(category, event, message, meta) {
    this.log('error', category, event, message, meta);
  }

  async flush() {
    await this._writeQueue;
  }

  _safeGetSecretVariants() {
    try {
      if (this.getSecretVariants) {
        const pre = this.getSecretVariants();
        if (Array.isArray(pre)) return pre;
      }
      const list = this.getSecrets();
      return Array.isArray(list) ? expandSecretVariants(list) : [];
    } catch {
      return [];
    }
  }

  async _appendLine(line, nowMs, gen = this._configGeneration) {
    if (gen !== this._configGeneration) return;
    const dir = this.getEffectiveDir();
    if (!isValidLogDir(dir, { allowUnc: dir === this.defaultDir })) {
      throw new Error('Refusing to write logs to forbidden or invalid directory');
    }
    if (this._ensuredDir !== dir) {
      await mkdir(dir, { recursive: true });
      if (gen !== this._configGeneration) return;
      this._ensuredDir = dir;
    }
    const activePath = join(dir, `${LOG_FILE_PREFIX}${formatDateTag(nowMs)}${LOG_FILE_EXT}`);
    try {
      const lst = await lstat(activePath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('Refusing to append log to symlink or non-regular file');
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    // Initialize active-file byte count on path change, periodically (every 50 writes),
    // or when approaching the 5 MiB roll threshold so concurrent multi-surface writes roll accurately.
    const needsStat =
      this._activeBytesPath !== activePath ||
      this._writesSinceStat >= 50 ||
      this._activeBytes >= Math.floor(MAX_LOG_FILE_BYTES * 0.85);
    if (needsStat) {
      try {
        const st = await stat(activePath);
        if (gen !== this._configGeneration) return;
        this._activeBytes = st.size;
      } catch {
        if (gen !== this._configGeneration) return;
        this._activeBytes = 0;
      }
      this._activeBytesPath = activePath;
      this._writesSinceStat = 0;
    }

    // Size-based roll if active daily file exceeds MAX_LOG_FILE_BYTES (no sync existsSync)
    if (this._activeBytes >= MAX_LOG_FILE_BYTES && nowMs >= this._rotationCooldownUntilMs) {
      this._rollSeq = (this._rollSeq + 1) % 1000;
      const seqStr = String(this._rollSeq).padStart(3, '0');
      const randHex = randomBytes(2).toString('hex');
      const rolledPath = join(
        dir,
        `${LOG_FILE_PREFIX}${formatDateTag(nowMs)}-${formatTimeCompact(nowMs)}-${seqStr}-${process.pid}-${randHex}${LOG_FILE_EXT}`,
      );
      let rotated = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await rename(activePath, rolledPath);
          rotated = true;
          break;
        } catch (err) {
          if (!RETRYABLE_RENAME_CODES.has(err?.code)) break;
          await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        }
      }
      if (gen !== this._configGeneration) return;
      if (rotated) {
        this._activeBytes = 0;
        this._activeBytesPath = activePath;
      } else {
        // Windows file-lock / permission failure: cool down before retrying rotation so
        // every log line is not stalled by repeated rename attempts.
        this._rotationCooldownUntilMs = nowMs + ROTATION_FAILURE_COOLDOWN_MS;
      }
    }

    if (gen !== this._configGeneration) return;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    try {
      await appendFile(activePath, line, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      if (gen !== this._configGeneration) throw err;
      // Invalidate cached byte count on any write error.
      this._activeBytes = 0;
      this._activeBytesPath = '';
      if (err?.code === 'ENOENT') {
        await mkdir(dir, { recursive: true });
        if (gen !== this._configGeneration) return;
        this._ensuredDir = dir;
        try {
          await appendFile(activePath, line, { encoding: 'utf8', mode: 0o600 });
        } catch (retryErr) {
          if (gen === this._configGeneration) {
            this._activeBytes = 0;
            this._activeBytesPath = '';
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }
    if (gen !== this._configGeneration) return;
    if (this._activeBytesPath === activePath) {
      this._activeBytes += lineBytes;
      this._writesSinceStat++;
    } else {
      this._activeBytesPath = activePath;
      this._activeBytes = lineBytes;
      this._writesSinceStat = 1;
    }

    if (nowMs - this._lastPruneAtMs >= PRUNE_INTERVAL_MS) {
      await this._pruneExpiredFiles(dir, nowMs, gen);
      if (gen === this._configGeneration) {
        this._lastPruneAtMs = nowMs;
      }
    }
  }

  async rotateAndPrune(nowMs = Date.now()) {
    const doRotate = async () => {
      const gen = this._configGeneration;
      const dir = this.getEffectiveDir();
      if (!isValidLogDir(dir)) return 0;
      try {
        await mkdir(dir, { recursive: true });
        if (gen === this._configGeneration) {
          this._ensuredDir = dir;
        }
      } catch {
        return 0;
      }
      if (gen !== this._configGeneration) return 0;
      const pruned = await this._pruneExpiredFiles(dir, nowMs, gen);
      if (gen === this._configGeneration) {
        this._lastPruneAtMs = nowMs;
      }
      return pruned;
    };
    const run = this._writeQueue.then(doRotate, doRotate);
    this._writeQueue = run.catch(() => {});
    return run;
  }

  async _pruneExpiredFiles(dir, nowMs = Date.now(), gen = this._configGeneration) {
    if (gen !== this._configGeneration) return 0;
    const cutoffMs = nowMs - this.config.retentionHours * 3600 * 1000;
    let deleted = 0;
    try {
      const names = (await readdir(dir)).filter(isManagedLogFile);
      await Promise.all(
        names.map(async (name) => {
          const full = join(dir, name);
          try {
            const st = await lstat(full);
            if (st.isFile() && st.mtimeMs < cutoffMs) {
              await unlink(full);
              deleted++;
            }
          } catch {
            // ignore individual file errors
          }
        }),
      );
    } catch {
      // ignore missing dir or readdir errors
    }
    if (deleted > 0) {
      if (gen === this._configGeneration) {
        this._activeBytes = 0;
        this._activeBytesPath = '';
        this._writesSinceStat = 0;
      }
      this._statsVersion++;
    }
    return deleted;
  }

  async getStats() {
    await this.flush();
    const dir = this.getEffectiveDir();
    let fileCount = 0;
    let totalBytes = 0;
    try {
      const names = (await readdir(dir)).filter(isManagedLogFile);
      const stats = await Promise.all(
        names.map((name) => lstat(join(dir, name)).catch(() => null)),
      );
      for (const st of stats) {
        if (st?.isFile()) {
          fileCount++;
          totalBytes += st.size;
        }
      }
    } catch {
      // dir does not exist yet
    }
    return {
      defaultDir: this.defaultDir,
      effectiveDir: dir,
      enabled: this.config.enabled,
      level: this.config.level,
      retentionHours: this.config.retentionHours,
      fileCount,
      totalBytes,
    };
  }

  async _readFileTailEntries(filePath, fileSize, { level, category, remaining }) {
    const CHUNK_BYTES = 64 * 1024;
    const collected = [];
    let fh;
    const tryPushLine = (lineBuf) => {
      const raw = lineBuf.toString('utf8').trim();
      if (!raw) return;
      try {
        const obj = JSON.parse(raw);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        if (level !== 'all' && obj.level !== level) return;
        if (category !== 'all' && obj.category !== category) return;
        collected.push(obj);
      } catch {
        // ignore malformed line
      }
    };
    try {
      fh = await open(filePath, 'r');
      let pos = (await fh.stat()).size;
      // Carry raw bytes (not decoded UTF-8 string) so multi-byte characters split across 64 KiB slices stay intact
      let carryBuf = Buffer.alloc(0);
      while (pos > 0 && collected.length < remaining) {
        const readSize = Math.min(CHUNK_BYTES, pos);
        pos -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, pos);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        const combined = carryBuf.length > 0 ? Buffer.concat([slice, carryBuf]) : slice;

        let lineEnd = combined.length;
        for (let idx = combined.length - 1; idx >= 0 && collected.length < remaining; idx--) {
          if (combined[idx] === 0x0a) {
            if (idx + 1 < lineEnd) {
              tryPushLine(combined.subarray(idx + 1, lineEnd));
            }
            lineEnd = idx;
          }
        }
        carryBuf = pos > 0 ? Buffer.from(combined.subarray(0, lineEnd)) : combined.subarray(0, lineEnd);
        if (pos > 0 && carryBuf.length > MAX_CARRY_BYTES) {
          carryBuf = Buffer.alloc(0);
        }
        if (pos === 0 && carryBuf.length > 0 && collected.length < remaining) {
          tryPushLine(carryBuf);
          carryBuf = Buffer.alloc(0);
        }
      }
      if (pos === 0 && carryBuf.length > 0 && collected.length < remaining) {
        tryPushLine(carryBuf);
      }
    } catch {
      // ignore read errors
    } finally {
      await fh?.close().catch(() => {});
    }
    return collected;
  }

  async readRecent({ level = 'all', category = 'all', limit = 120 } = {}) {
    await this.flush();
    const dir = this.getEffectiveDir();
    const cap = Math.max(1, Math.min(500, Number(limit) || 120));
    const entries = [];
    let fileCount = 0;
    let totalBytes = 0;

    const baseStats = () => ({
      defaultDir: this.defaultDir,
      effectiveDir: dir,
      enabled: this.config.enabled,
      level: this.config.level,
      retentionHours: this.config.retentionHours,
      fileCount,
      totalBytes,
    });

    let files = [];
    try {
      const names = await readdir(dir);
      const managed = names.filter(isManagedLogFile);
      const withStat = await Promise.all(
        managed.map(async (name) => {
          const full = join(dir, name);
          try {
            const st = await lstat(full);
            return st.isFile() ? { name, full, size: st.size, mtimeMs: st.mtimeMs } : null;
          } catch {
            return null;
          }
        }),
      );
      files = withStat.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      fileCount = files.length;
      for (const f of files) totalBytes += f.size;
    } catch {
      return { ...baseStats(), entries };
    }

    for (const file of files) {
      if (entries.length >= cap) break;
      const batch = await this._readFileTailEntries(file.full, file.size, {
        level,
        category,
        remaining: cap - entries.length,
      });
      entries.push(...batch);
    }

    return { ...baseStats(), entries };
  }

  async summarizeRecentIssues({ limit = 300, maxGroups = 15, secrets = [] } = {}) {
    const safeSecrets = Array.isArray(secrets) ? secrets : [];
    const variants = expandSecretVariants(safeSecrets);
    const { entries } = await this.readRecent({ level: 'all', limit });
    const map = new Map();
    let totalWarnings = 0;
    let totalErrors = 0;
    const cleanText = (val, maxLen) =>
      redactLocalPaths(redactWithVariants(String(val ?? '').replace(/[\r\n]+/gu, ' ').trim(), variants)).slice(0, maxLen);
    for (const e of entries) {
      if (!e || (e.level !== 'warn' && e.level !== 'error')) continue;
      if (e.level === 'warn') totalWarnings++;
      else totalErrors++;
      const providerId = cleanText(e.meta?.providerId || '', 64);
      const event = cleanText(e.event || 'unknown', 80) || 'unknown';
      const category = cleanText(e.category || 'plugin', 32) || 'plugin';
      const key = `${e.level}|${category}|${event}|${providerId}`;
      const sampleMsg = cleanText(e.msg || '', 140);
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          level: e.level,
          category,
          event,
          ...(providerId ? { providerId } : {}),
          count: 1,
          latestTs: e.ts || '',
          sampleMsg,
        });
      } else {
        prev.count++;
        if (String(e.ts || '') > prev.latestTs) {
          prev.latestTs = e.ts || '';
          if (sampleMsg) prev.sampleMsg = sampleMsg;
        }
      }
    }
    const groups = [...map.values()]
      .sort((a, b) => b.count - a.count || String(b.latestTs).localeCompare(String(a.latestTs)))
      .slice(0, Math.max(1, Math.min(50, Number(maxGroups) || 15)));
    return {
      totalWarnings,
      totalErrors,
      groups,
    };
  }

  async clearLogs() {
    const doClear = async () => {
      const dir = this.getEffectiveDir();
      let deletedCount = 0;
      try {
        const names = (await readdir(dir)).filter(isManagedLogFile);
        await Promise.all(
          names.map(async (name) => {
            try {
              await unlink(join(dir, name));
              deletedCount++;
            } catch {
              // ignore
            }
          }),
        );
      } catch {
        // dir does not exist
      }
      this._activeBytes = 0;
      this._activeBytesPath = '';
      this._writesSinceStat = 0;
      this._rotationCooldownUntilMs = 0;
      this._statsVersion++;
      return { deletedCount };
    };
    const run = this._writeQueue.then(doClear, doClear);
    this._writeQueue = run.catch(() => {});
    return run;
  }
}
