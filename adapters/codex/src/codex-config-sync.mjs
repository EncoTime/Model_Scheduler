/**
 * Explicit, user-confirmed controlled config sync for OpenAI Codex (`config.toml`).
 *
 * Security & compliance invariants:
 *   - Manages ONLY the delimited `# BEGIN/END MODEL_SCHEDULER_DIRECT_GATEWAY` block
 *     in `$CODEX_HOME/config.toml` and `$CODEX_HOME/model-scheduler-catalog.json`.
 *   - Never reads, writes, or inspects Codex credential files.
 *   - Preserves all existing user tables/settings (e.g. `[model_providers.packycode]`).
 *   - Creates a one-time backup before the first modification and supports lossless restore.
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveSafeHomedir } from '#core/runners/base.mjs';

export const CODEX_GATEWAY_BEGIN = '# BEGIN MODEL_SCHEDULER_DIRECT_GATEWAY';
export const CODEX_GATEWAY_END = '# END MODEL_SCHEDULER_DIRECT_GATEWAY';
const CODEX_CATALOG_FILENAME = 'model-scheduler-catalog.json';
const BACKUP_FILENAME = 'codex-config.toml.backup';
const META_FILENAME = 'codex-config-sync.meta.json';

function escapeTomlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const MANAGED_BLOCK_RE = new RegExp(
  `(?:\\r?\\n)*^[ \\t]*${escapeRegExp(CODEX_GATEWAY_BEGIN)}[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*${escapeRegExp(CODEX_GATEWAY_END)}[ \\t]*(?:\\r?\\n)?`,
  'gmu',
);

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function atomicWriteFile(filePath, content, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(tmp, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_RENAME_CODES.has(err?.code)) throw err;
        await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    await rm(tmp, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    throw err;
  }
}

function applyEol(text, eol) {
  const lf = String(text ?? '').replace(/\r\n/gu, '\n');
  return eol === '\r\n' ? lf.replace(/\n/gu, '\r\n') : lf;
}

export function resolveCodexConfigPaths({ env = process.env, dataDir = '' } = {}) {
  const safeHome = resolveSafeHomedir();
  const codexHome =
    String(env?.CODEX_HOME || '').trim() ||
    (safeHome ? join(safeHome, '.codex') : join(tmpdir(), 'model-scheduler-codex'));
  const resolvedHome = resolve(codexHome);
  const resolvedDataDir = dataDir
    ? resolve(dataDir)
    : join(resolvedHome, 'plugin_data', 'model-scheduler');
  return {
    codexHome: resolvedHome,
    configPath: join(resolvedHome, 'config.toml'),
    catalogPath: join(resolvedHome, CODEX_CATALOG_FILENAME),
    backupPath: join(resolvedDataDir, BACKUP_FILENAME),
    metaPath: join(resolvedDataDir, META_FILENAME),
  };
}

export function buildCodexConfigSnippet({ v1BaseUrl, bearerToken, models = [] } = {}) {
  const url = String(v1BaseUrl || '').trim();
  const token = String(bearerToken || '').trim();
  const sanitizeModelComment = (raw) => {
    let s = String(raw ?? '').replace(/[\r\n\u0000-\u001F\u007F]+/gu, '');
    let prev;
    do {
      prev = s;
      s = s.replaceAll(CODEX_GATEWAY_BEGIN, '').replaceAll(CODEX_GATEWAY_END, '');
    } while (s !== prev);
    return s.trim();
  };
  const modelIds = Array.isArray(models)
    ? models.map((m) => sanitizeModelComment(m?.id || m || '')).filter(Boolean)
    : [];
  const lines = [
    CODEX_GATEWAY_BEGIN,
    '[model_providers.model-scheduler]',
    'name = "Model Scheduler"',
    `base_url = ${escapeTomlString(url)}`,
    'wire_api = "responses"',
    `experimental_bearer_token = ${escapeTomlString(token)}`,
  ];
  if (modelIds.length > 0) {
    lines.push(`# Available models: ${modelIds.slice(0, 24).join(', ')}`);
  }
  lines.push(CODEX_GATEWAY_END);
  return lines.join('\n');
}

function stripManagedBlock(rawText) {
  return String(rawText || '')
    .replace(/\r\n/gu, '\n')
    .replace(MANAGED_BLOCK_RE, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trimEnd();
}

function parseManagedBaseUrl(rawText) {
  const blockMatch = new RegExp(
    `^[ \\t]*${escapeRegExp(CODEX_GATEWAY_BEGIN)}[ \\t]*\\r?\\n([\\s\\S]*?)^[ \\t]*${escapeRegExp(CODEX_GATEWAY_END)}[ \\t]*$`,
    'mu',
  ).exec(String(rawText || ''));
  if (!blockMatch) return '';
  const urlMatch = /^\s*base_url\s*=\s*"([^"]+)"/mu.exec(blockMatch[1]);
  return urlMatch ? urlMatch[1] : '';
}

async function readMeta(metaPath) {
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(metaPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export async function getCodexConfigSyncStatus({ env = process.env, dataDir = '' } = {}) {
  const { configPath, catalogPath, backupPath, metaPath } = resolveCodexConfigPaths({ env, dataDir });
  let raw = '';
  if (existsSync(configPath)) {
    try {
      raw = await readFile(configPath, 'utf8');
    } catch {
      raw = '';
    }
  }
  const managedBlockPresent =
    raw.includes(CODEX_GATEWAY_BEGIN) && raw.includes(CODEX_GATEWAY_END);
  const meta = await readMeta(metaPath);
  const hasBackup = Boolean(meta || existsSync(backupPath));
  return {
    configPath,
    catalogPath,
    synced: managedBlockPresent,
    managedBlockPresent,
    hasBackup,
    currentBaseUrl: managedBlockPresent ? parseManagedBaseUrl(raw) : '',
  };
}

export async function syncCodexHostConfig({
  env = process.env,
  dataDir = '',
  v1BaseUrl,
  bearerToken,
  models = [],
} = {}) {
  const url = String(v1BaseUrl || '').trim();
  const token = String(bearerToken || '').trim();
  if (!url || !token) {
    throw new Error('Direct gateway is not running.');
  }

  const { codexHome, configPath, catalogPath, backupPath, metaPath } = resolveCodexConfigPaths({
    env,
    dataDir,
  });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(dirname(metaPath), { recursive: true, mode: 0o700 });

  const existed = existsSync(configPath);
  const existingRaw = existed ? await readFile(configPath, 'utf8') : '';

  if (!(await readMeta(metaPath))) {
    if (existed) {
      await atomicWriteFile(backupPath, existingRaw, 0o600);
    }
    await atomicWriteFile(
      metaPath,
      JSON.stringify({ existed, backedUpAt: new Date().toISOString() }, null, 2),
      0o600,
    );
  }

  const catalogEntries = (Array.isArray(models) ? models : [])
    .filter((m) => m && typeof m === 'object' && m.id)
    .map((m) => ({
      slug: String(m.id),
      display_name: String(m.name || m.id),
      description: String(m.description || ''),
    }));
  await atomicWriteFile(catalogPath, `${JSON.stringify({ models: catalogEntries }, null, 2)}\n`, 0o600);

  const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
  const cleaned = stripManagedBlock(existingRaw);
  const snippet = buildCodexConfigSnippet({ v1BaseUrl: url, bearerToken: token, models });
  const nextRaw = cleaned ? `${cleaned}\n\n${snippet}\n` : `${snippet}\n`;
  await atomicWriteFile(configPath, applyEol(nextRaw, eol), 0o600);

  return {
    ok: true,
    configPath,
    catalogPath,
    synced: true,
    managedBlockPresent: true,
    hasBackup: true,
    currentBaseUrl: url,
  };
}

export async function restoreCodexHostConfig({ env = process.env, dataDir = '' } = {}) {
  const { configPath, catalogPath, backupPath, metaPath } = resolveCodexConfigPaths({
    env,
    dataDir,
  });
  const meta = await readMeta(metaPath);

  if (existsSync(configPath)) {
    const existingRaw = await readFile(configPath, 'utf8');
    const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
    const cleaned = stripManagedBlock(existingRaw);
    const existingLfTrimmed = existingRaw.replace(/\r\n/gu, '\n').trimEnd();
    if (!cleaned.trim() && meta && meta.existed === false) {
      await rm(configPath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    } else if (cleaned !== existingLfTrimmed) {
      await atomicWriteFile(configPath, cleaned ? applyEol(`${cleaned}\n`, eol) : '', 0o600);
    }
  }

  await rm(catalogPath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  const hasBackup = Boolean(meta || existsSync(backupPath));

  return {
    ok: true,
    configPath,
    catalogPath,
    synced: false,
    managedBlockPresent: false,
    hasBackup,
    currentBaseUrl: '',
    restored: true,
  };
}
