import { existsSync } from 'node:fs';
import { appendFile, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { redactSecrets } from './redactor.mjs';

export const VALID_LOG_LEVELS = new Set(['info', 'warn', 'error']);
export const DEFAULT_LOG_LEVEL = 'info';
export const DEFAULT_LOG_RETENTION_HOURS = 72;
export const MIN_LOG_RETENTION_HOURS = 1;
export const MAX_LOG_RETENTION_HOURS = 720;
export const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB per file before rolling

const LEVEL_WEIGHT = {
  info: 10,
  warn: 20,
  error: 30,
};

const LOG_FILE_PREFIX = 'model-scheduler-';
const LOG_FILE_EXT = '.jsonl';
const PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

export function isValidLogDir(raw) {
  if (raw === '' || raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/[\r\n\0]/u.test(trimmed)) return false;
  if (/\bsk-[A-Za-z0-9_-]{8,}\b/u.test(trimmed) || /\bBearer\s+[A-Za-z0-9._-]{8,}\b/iu.test(trimmed)) {
    return false;
  }
  return isAbsolute(trimmed);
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
  const rawHours = Number(raw.retentionHours);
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
  return `${hh}${mi}${ss}`;
}

function isManagedLogFile(name) {
  return name.startsWith(LOG_FILE_PREFIX) && name.endsWith(LOG_FILE_EXT);
}

function sanitizeMeta(meta, secrets) {
  if (meta === undefined || meta === null) return undefined;
  try {
    const raw = JSON.stringify(meta);
    if (!raw || raw === '{}') return undefined;
    const clipped = raw.length > 4000 ? `${raw.slice(0, 3997)}...` : raw;
    const cleanStr = redactSecrets(clipped, secrets);
    try {
      return JSON.parse(cleanStr);
    } catch {
      return { raw: cleanStr };
    }
  } catch {
    return { raw: redactSecrets(String(meta), secrets).slice(0, 500) };
  }
}

export class PluginLogger {
  constructor({ defaultDir, config = {}, getSecrets = () => [] } = {}) {
    this.defaultDir = defaultDir;
    this.getSecrets = typeof getSecrets === 'function' ? getSecrets : () => [];
    this.config = normalizeLoggingConfig(config);
    this._writeQueue = Promise.resolve();
    this._lastPruneAtMs = 0;
  }

  getEffectiveDir() {
    const custom = (this.config.dir || '').trim();
    return custom || this.defaultDir;
  }

  configure(nextConfig) {
    this.config = normalizeLoggingConfig(nextConfig, this.config);
    this._lastPruneAtMs = 0;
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
    const secrets = this._safeGetSecrets();
    const cleanMsg = redactSecrets(String(message ?? ''), secrets).slice(0, 1200);
    const cleanMeta = sanitizeMeta(meta, secrets);
    const entry = {
      ts: new Date(nowMs).toISOString(),
      level: lvl,
      category: cat,
      event: String(event || 'log'),
      msg: cleanMsg,
      ...(cleanMeta !== undefined ? { meta: cleanMeta } : {}),
    };
    const line = JSON.stringify(entry) + '\n';
    this._writeQueue = this._writeQueue
      .then(() => this._appendLine(line, nowMs))
      .catch(() => {});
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

  _safeGetSecrets() {
    try {
      const list = this.getSecrets();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async _appendLine(line, nowMs) {
    const dir = this.getEffectiveDir();
    await mkdir(dir, { recursive: true });
    const activePath = join(dir, `${LOG_FILE_PREFIX}${formatDateTag(nowMs)}${LOG_FILE_EXT}`);

    // Size-based roll if active daily file exceeds MAX_LOG_FILE_BYTES
    if (existsSync(activePath)) {
      try {
        const st = await stat(activePath);
        if (st.size >= MAX_LOG_FILE_BYTES) {
          const rolledPath = join(
            dir,
            `${LOG_FILE_PREFIX}${formatDateTag(nowMs)}-${formatTimeCompact(nowMs)}${LOG_FILE_EXT}`,
          );
          await rename(activePath, rolledPath).catch(() => {});
        }
      } catch {
        // ignore stat race
      }
    }

    await appendFile(activePath, line, { encoding: 'utf8', mode: 0o644 });

    if (nowMs - this._lastPruneAtMs >= PRUNE_INTERVAL_MS) {
      await this._pruneExpiredFiles(dir, nowMs);
      this._lastPruneAtMs = nowMs;
    }
  }

  async rotateAndPrune(nowMs = Date.now()) {
    const dir = this.getEffectiveDir();
    await mkdir(dir, { recursive: true }).catch(() => {});
    const pruned = await this._pruneExpiredFiles(dir, nowMs);
    this._lastPruneAtMs = nowMs;
    return pruned;
  }

  async _pruneExpiredFiles(dir, nowMs = Date.now()) {
    if (!existsSync(dir)) return 0;
    const cutoffMs = nowMs - this.config.retentionHours * 3600 * 1000;
    let deleted = 0;
    try {
      const names = await readdir(dir);
      for (const name of names) {
        if (!isManagedLogFile(name)) continue;
        const full = join(dir, name);
        try {
          const st = await stat(full);
          if (st.isFile() && st.mtimeMs < cutoffMs) {
            await unlink(full);
            deleted++;
          }
        } catch {
          // ignore individual file errors
        }
      }
    } catch {
      // ignore readdir errors
    }
    return deleted;
  }

  async getStats() {
    await this.flush();
    const dir = this.getEffectiveDir();
    let fileCount = 0;
    let totalBytes = 0;
    if (existsSync(dir)) {
      try {
        const names = await readdir(dir);
        for (const name of names) {
          if (!isManagedLogFile(name)) continue;
          try {
            const st = await stat(join(dir, name));
            if (st.isFile()) {
              fileCount++;
              totalBytes += st.size;
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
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
    try {
      fh = await open(filePath, 'r');
      let pos = fileSize;
      let carry = '';
      while (pos > 0 && collected.length < remaining) {
        const readSize = Math.min(CHUNK_BYTES, pos);
        pos -= readSize;
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, pos);
        if (bytesRead <= 0) break;
        const chunkText = buf.toString('utf8', 0, bytesRead) + carry;
        const lines = chunkText.split(/\r?\n/u);
        carry = pos > 0 ? lines.shift() || '' : '';
        for (let i = lines.length - 1; i >= 0 && collected.length < remaining; i--) {
          const raw = lines[i].trim();
          if (!raw) continue;
          try {
            const obj = JSON.parse(raw);
            if (level !== 'all' && obj.level !== level) continue;
            if (category !== 'all' && obj.category !== category) continue;
            collected.push(obj);
          } catch {
            // ignore malformed line
          }
        }
      }
      if (carry.trim() && collected.length < remaining) {
        try {
          const obj = JSON.parse(carry.trim());
          if ((level === 'all' || obj.level === level) && (category === 'all' || obj.category === category)) {
            collected.push(obj);
          }
        } catch {
          // ignore malformed line
        }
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

    if (!existsSync(dir)) {
      return { ...baseStats(), entries };
    }

    let files = [];
    try {
      const names = await readdir(dir);
      const managed = names.filter(isManagedLogFile);
      const withStat = await Promise.all(
        managed.map(async (name) => {
          const full = join(dir, name);
          try {
            const st = await stat(full);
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

  async clearLogs() {
    await this.flush();
    const dir = this.getEffectiveDir();
    let deletedCount = 0;
    if (existsSync(dir)) {
      try {
        const names = await readdir(dir);
        for (const name of names) {
          if (!isManagedLogFile(name)) continue;
          try {
            await unlink(join(dir, name));
            deletedCount++;
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
    return { deletedCount };
  }
}
