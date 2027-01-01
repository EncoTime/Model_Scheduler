/**
 * Explicit, user-confirmed controlled config sync for Hermes Agent (`config.yaml`).
 *
 * Security & compliance invariants:
 *   - Manages ONLY the delimited `# BEGIN/END MODEL_SCHEDULER_DIRECT_GATEWAY` block
 *     inside `$HERMES_HOME/config.yaml`.
 *   - Never reads or modifies any private credential store.
 *   - Preserves all existing YAML keys and provider entries.
 *   - Creates a one-time backup before the first modification and supports lossless restore.
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { resolveSafeHomedir } from '#core/runners/base.mjs';

export const HERMES_GATEWAY_BEGIN = '# BEGIN MODEL_SCHEDULER_DIRECT_GATEWAY';
export const HERMES_GATEWAY_END = '# END MODEL_SCHEDULER_DIRECT_GATEWAY';
const BACKUP_FILENAME = 'hermes-config.yaml.backup';
const META_FILENAME = 'hermes-config-sync.meta.json';

function escapeYamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const MANAGED_BLOCK_RE = new RegExp(
  `(?:\\r?\\n)*^[ \\t]*${escapeRegExp(HERMES_GATEWAY_BEGIN)}[ \\t]*\\r?\\n[\\s\\S]*?^[ \\t]*${escapeRegExp(HERMES_GATEWAY_END)}[ \\t]*(?:\\r?\\n)?`,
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

export function resolveHermesConfigPaths({ env = process.env, dataDir = '' } = {}) {
  const hermesHome = String(env?.HERMES_HOME || '').trim() || join(resolveSafeHomedir(), '.hermes');
  const resolvedHome = resolve(hermesHome);
  const resolvedDataDir = dataDir
    ? resolve(dataDir)
    : join(resolvedHome, 'plugin-data', 'model-scheduler');
  return {
    hermesHome: resolvedHome,
    configPath: join(resolvedHome, 'config.yaml'),
    backupPath: join(resolvedDataDir, BACKUP_FILENAME),
    metaPath: join(resolvedDataDir, META_FILENAME),
  };
}

function buildProviderEntriesLines({
  v1BaseUrl,
  bearerToken,
  models = [],
  indent = '  ',
  stepIndent = '  ',
} = {}) {
  const url = String(v1BaseUrl || '').trim();
  const token = String(bearerToken || '').trim();
  const modelIds = Array.isArray(models)
    ? models.map((m) => String(m?.id || m || '').replace(/[\r\n\u0000-\u001F\u007F]+/gu, '').trim()).filter(Boolean)
    : [];
  const inner = `${indent}${stepIndent}`;
  const listIndent = `${inner}${stepIndent}`;
  const lines = [
    `${indent}model_scheduler:`,
    `${inner}base_url: ${escapeYamlString(url)}`,
    `${inner}api_key: ${escapeYamlString(token)}`,
    `${inner}default_model: "auto"`,
  ];
  if (modelIds.length > 0) {
    lines.push(`${inner}models:`);
    for (const id of modelIds.slice(0, 64)) {
      lines.push(`${listIndent}- ${escapeYamlString(id)}`);
    }
  }
  return lines;
}

export function buildHermesConfigSnippet({
  v1BaseUrl,
  bearerToken,
  models = [],
  nestedUnderProviders = false,
  entryIndent = '  ',
  stepIndent = '  ',
} = {}) {
  if (nestedUnderProviders) {
    return [
      `${entryIndent}${HERMES_GATEWAY_BEGIN}`,
      ...buildProviderEntriesLines({ v1BaseUrl, bearerToken, models, indent: entryIndent, stepIndent }),
      `${entryIndent}${HERMES_GATEWAY_END}`,
    ].join('\n');
  }
  return [
    HERMES_GATEWAY_BEGIN,
    'providers:',
    ...buildProviderEntriesLines({ v1BaseUrl, bearerToken, models, indent: entryIndent, stepIndent }),
    HERMES_GATEWAY_END,
  ].join('\n');
}

function detectProvidersEntryIndent(afterHeaderText) {
  const lines = String(afterHeaderText || '').split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = /^([ \t]+)\S/u.exec(line);
    if (!m) break;
    return m[1];
  }
  return '  ';
}

function restoreEmptyProvidersHeader(rawText) {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/u);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(providers:)([ \t]*)(#.*)?$/u.exec(line);
    if (m) {
      let hasChild = false;
      for (let j = i + 1; j < lines.length; j++) {
        const nextTrim = lines[j].trim();
        if (!nextTrim || nextTrim.startsWith('#')) continue;
        hasChild = /^[ \t]+\S/u.test(lines[j]);
        break;
      }
      if (!hasChild) {
        const comment = m[3] ? ` ${m[3]}` : '';
        out.push(`providers: {}${comment}`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

function stripManagedBlock(rawText) {
  return String(rawText || '')
    .replace(MANAGED_BLOCK_RE, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trimEnd();
}

function parseManagedBaseUrl(rawText) {
  const blockMatch = new RegExp(
    `^[ \\t]*${escapeRegExp(HERMES_GATEWAY_BEGIN)}[ \\t]*\\r?\\n([\\s\\S]*?)^[ \\t]*${escapeRegExp(HERMES_GATEWAY_END)}[ \\t]*$`,
    'mu',
  ).exec(String(rawText || ''));
  if (!blockMatch) return '';
  const urlMatch = /^\s*base_url:\s*["']?([^"'\r\n]+)["']?/mu.exec(blockMatch[1]);
  return urlMatch ? urlMatch[1].trim() : '';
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

export async function getHermesConfigSyncStatus({ env = process.env, dataDir = '' } = {}) {
  const { configPath, backupPath, metaPath } = resolveHermesConfigPaths({ env, dataDir });
  let raw = '';
  if (existsSync(configPath)) {
    try {
      raw = await readFile(configPath, 'utf8');
    } catch {
      raw = '';
    }
  }
  const managedBlockPresent =
    raw.includes(HERMES_GATEWAY_BEGIN) && raw.includes(HERMES_GATEWAY_END);
  const meta = await readMeta(metaPath);
  const hasBackup = Boolean(meta || existsSync(backupPath));
  return {
    configPath,
    synced: managedBlockPresent,
    managedBlockPresent,
    hasBackup,
    currentBaseUrl: managedBlockPresent ? parseManagedBaseUrl(raw) : '',
  };
}

export async function syncHermesHostConfig({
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

  const { hermesHome, configPath, backupPath, metaPath } = resolveHermesConfigPaths({
    env,
    dataDir,
  });
  await mkdir(hermesHome, { recursive: true, mode: 0o700 });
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

  const cleaned = stripManagedBlock(existingRaw);
  const flowProvidersRe = /^providers:[ \t]*\{(?![ \t]*\})/mu;
  if (flowProvidersRe.test(cleaned)) {
    throw new Error(
      'Existing "providers" uses inline flow-style YAML ({ ... }). Convert it to block style before syncing.',
    );
  }
  const providersHeaderRe = /^providers:[ \t]*(?:\{\s*\}|null|Null|NULL|~)?[ \t]*(?:#.*)?$/mu;
  const headerMatch = providersHeaderRe.exec(cleaned);

  let nextRaw;
  if (headerMatch) {
    const before = cleaned.slice(0, headerMatch.index);
    const after = cleaned.slice(headerMatch.index + headerMatch[0].length);
    const trimmedAfter = after.replace(/^\r?\n/u, '');
    const entryIndent = detectProvidersEntryIndent(trimmedAfter);
    const snippet = buildHermesConfigSnippet({
      v1BaseUrl: url,
      bearerToken: token,
      models,
      nestedUnderProviders: true,
      entryIndent,
      stepIndent: entryIndent.includes('\t') ? '\t' : '  ',
    });
    const replacedHeader = headerMatch[0]
      .replace(/^providers:[ \t]*(?:\{\s*\}|null|Null|NULL|~)/u, 'providers:')
      .trimEnd();
    nextRaw = trimmedAfter
      ? `${before}${replacedHeader}\n${snippet}\n${trimmedAfter}\n`
      : `${before}${replacedHeader}\n${snippet}\n`;
  } else {
    const snippet = buildHermesConfigSnippet({
      v1BaseUrl: url,
      bearerToken: token,
      models,
      nestedUnderProviders: false,
    });
    const docEndMatch = !cleaned
      ? null
      : /^\.\.\.[ \t]*(?:#.*)?$/u.exec(cleaned) || /\n(\.\.\.[ \t]*(?:#.*)?)\s*$/u.exec(cleaned);
    if (docEndMatch) {
      const marker = docEndMatch[1] || docEndMatch[0];
      const bodyBeforeMarker = docEndMatch[1] ? cleaned.slice(0, docEndMatch.index).trimEnd() : '';
      nextRaw = bodyBeforeMarker
        ? `${bodyBeforeMarker}\n\n${snippet}\n${marker}\n`
        : `${snippet}\n${marker}\n`;
    } else {
      nextRaw = cleaned ? `${cleaned}\n\n${snippet}\n` : `${snippet}\n`;
    }
  }

  const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
  await atomicWriteFile(configPath, applyEol(nextRaw, eol), 0o600);

  return {
    ok: true,
    configPath,
    synced: true,
    managedBlockPresent: true,
    hasBackup: true,
    currentBaseUrl: url,
  };
}

export async function restoreHermesHostConfig({ env = process.env, dataDir = '' } = {}) {
  const { configPath, backupPath, metaPath } = resolveHermesConfigPaths({
    env,
    dataDir,
  });
  const meta = await readMeta(metaPath);

  if (existsSync(configPath)) {
    const existingRaw = await readFile(configPath, 'utf8');
    const eol = existingRaw.includes('\r\n') ? '\r\n' : '\n';
    const cleaned = restoreEmptyProvidersHeader(stripManagedBlock(existingRaw));
    const existingLfTrimmed = existingRaw.replace(/\r\n/gu, '\n').trimEnd();
    if (!cleaned.trim() && meta && meta.existed === false) {
      await rm(configPath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    } else if (cleaned !== existingLfTrimmed) {
      await atomicWriteFile(configPath, cleaned ? applyEol(`${cleaned}\n`, eol) : '', 0o600);
    }
  }

  const hasBackup = Boolean(meta || existsSync(backupPath));

  return {
    ok: true,
    configPath,
    synced: false,
    managedBlockPresent: false,
    hasBackup,
    currentBaseUrl: '',
    restored: true,
  };
}
