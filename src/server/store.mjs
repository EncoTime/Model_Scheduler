/**
 * Atomic dual-file persistence for Model_Scheduler:
 *   - config.json: non-sensitive routing, dynamic providers, failover policy, CLI paths
 *   - secrets.json: pay-as-you-go API keys only (never returned in plaintext to UI or LLM)
 *   - runs.json: recent run history (redacted metadata only)
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { compareSemver, validateConfiguredCliPath } from './cli-manager.mjs';
import {
  DEFAULT_LOG_LEVEL,
  DEFAULT_LOG_RETENTION_HOURS,
  MAX_LOG_RETENTION_HOURS,
  MIN_LOG_RETENTION_HOURS,
  VALID_LOG_LEVELS,
  isValidLogDir,
  normalizeLoggingConfig,
} from './logger.mjs';
import {
  isPackyCodeProvider,
  isPackyConsoleUrl,
  PACKYCODE_CONSOLE_URL,
} from './packycode.mjs';
import { findProviderTemplate } from './provider-templates.mjs';
import { maskKey, safeShortMessage } from './redactor.mjs';
import {
  createDefaultTriggers,
  DEFAULT_TRIGGER_ID,
  MAX_TRIGGER_COUNT,
  normalizeTriggers,
  validateTriggerPhrase,
} from './triggers.mjs';
import { parseGithubRepo } from './updater.mjs';

export const CONFIG_SCHEMA_VERSION = 2;
export const BACKUP_FORMAT = 'model-scheduler-backup';
export const SUPPORTED_LANGUAGES = Object.freeze(['zh', 'en', 'ko', 'ja', 'ru', 'la']);
const VALID_LANGUAGES = new Set(SUPPORTED_LANGUAGES);
const MAX_RUN_HISTORY = 40;

const VALID_WIRE_APIS = new Set(['chat', 'responses', 'anthropic']);
const VALID_CLIS = new Set(['agy', 'codex', 'claude', 'opencode', 'dsh']);
const VALID_PROVIDER_CLIS = new Set(['auto', 'agy', 'codex', 'claude', 'opencode', 'dsh']);
const VALID_SLOT_RUNNERS = new Set(['auto', 'http', 'codex', 'claude', 'dsh', 'opencode']);
const SEMVER_EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

export const OFFICIAL_BASE_URLS = Object.freeze({
  agy: '',
  openai: 'https://api.openai.com/v1',
  opencode: 'https://opencode.ai/zen/go/v1',
  deepseek: 'https://api.deepseek.com/v1',
  claude: 'https://api.anthropic.com',
});

export function getEffectiveBaseUrl(provider) {
  if (!provider) return '';
  const custom = String(provider.baseUrl ?? '').trim();
  if (custom) return custom;
  return provider.defaultBaseUrl || OFFICIAL_BASE_URLS[provider.id] || '';
}

function normalizeCustomBaseUrl(defaultBaseUrl, rawBaseUrl) {
  const trimmed = String(rawBaseUrl ?? '').trim();
  if (!trimmed) return '';
  const official = String(defaultBaseUrl ?? '').trim();
  if (official && trimmed.replace(/\/+$/u, '').toLowerCase() === official.replace(/\/+$/u, '').toLowerCase()) {
    return '';
  }
  return trimmed;
}

function normalizeWireApi(raw, fallback = 'chat') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_WIRE_APIS.has(val) ? val : fallback;
}

function normalizeCli(raw, fallback = 'auto') {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_PROVIDER_CLIS.has(val) ? val : fallback;
}

function normalizeSlotRunner(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  return VALID_SLOT_RUNNERS.has(val) ? val : 'auto';
}

function slugifyId(name) {
  const slug = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 28);
  return slug || `custom-${randomUUID().slice(0, 6)}`;
}

function createBuiltinAgyProvider() {
  return {
    id: 'agy',
    name: 'Antigravity',
    builtin: true,
    templateId: 'agy',
    kind: 'subscription',
    cli: 'agy',
    enabled: true,
    defaultBaseUrl: '',
    baseUrl: '',
    wireApi: 'chat',
    defaultModel: '',
    quotaGroupOverride: '',
    timeoutSec: 300,
    planSandbox: 'read-only',
    implementSandbox: 'workspace-write',
    fetchedModels: [],
    selectedModels: [],
    modelsFetchedAt: null,
  };
}

export function createDefaultConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    uiLanguage: 'zh',
    providers: {
      agy: createBuiltinAgyProvider(),
    },
    routing: {
      plan: [
        {
          id: 'plan-agy-default',
          providerId: 'agy',
          model: '',
          label: 'Antigravity',
          enabled: true,
          quotaGroup: '',
          runner: 'auto',
        },
      ],
      implement: [
        {
          id: 'impl-agy-default',
          providerId: 'agy',
          model: '',
          label: 'Antigravity',
          enabled: true,
          quotaGroup: '',
          runner: 'auto',
        },
      ],
    },
    failover: {
      agyReservePercent: 5,
      agyUsageCacheSec: 120,
      rateLimitCooldownSec: 60,
      networkCooldownSec: 30,
      quotaExhaustedCooldownSec: 1800,
      maxProviderSwitches: 5,
      maxKeyRetriesPerProvider: 3,
      maxReviewRounds: 2,
    },
    cliPaths: {
      agy: '',
      codex: '',
      claude: '',
      opencode: '',
      dsh: '',
    },
    updater: {
      defaultRepo: 'EncoTime/Model_Scheduler',
      repo: '',
      channel: 'stable',
      assetName: 'model-scheduler-plugin.zip',
      checksumAssetName: 'SHA256SUMS.txt',
    },
    logging: {
      enabled: true,
      level: DEFAULT_LOG_LEVEL,
      retentionHours: DEFAULT_LOG_RETENTION_HOURS,
      dir: '',
    },
    triggers: createDefaultTriggers(),
  };
}

function createDefaultSecrets() {
  return {
    schemaVersion: 1,
    keys: {},
    roundRobinCursor: {},
    balanceCredentials: {},
  };
}

function assertNotPackyConsoleUrl(rawUrl) {
  if (rawUrl && isPackyConsoleUrl(rawUrl)) {
    throw new Error(
      'https://www.packyapi.ai 是 PackyCode 控制台网页地址，不能作为 API Base URL。请使用 https://cf.api.fan（全球）或 https://slb-v1.api.fan（优化线路）。',
    );
  }
}

function sanitizeProviderRecord(id, incoming) {
  const tpl = findProviderTemplate(incoming?.templateId || id);
  const rawCli = id === 'agy' ? 'agy' : normalizeCli(incoming?.cli, tpl?.cli || 'auto');
  const isSubscription = id === 'agy' || rawCli === 'opencode' || tpl?.kind === 'subscription';
  const cli = id === 'agy' ? 'agy' : isSubscription ? 'opencode' : 'auto';
  const defaultBaseUrl =
    id === 'agy'
      ? ''
      : String(incoming?.defaultBaseUrl ?? tpl?.defaultBaseUrl ?? OFFICIAL_BASE_URLS[id] ?? '').trim();
  const fallbackWire = tpl?.wireApi || (rawCli === 'claude' ? 'anthropic' : 'chat');

  const isPacky = isPackyCodeProvider(
    { templateId: incoming?.templateId || tpl?.id || id, baseUrl: incoming?.baseUrl, defaultBaseUrl },
  );
  const rawTokenGroup = String(incoming?.tokenGroup ?? tpl?.tokenGroup ?? '').trim().slice(0, 40);
  const rawConsoleUrl = String(incoming?.consoleUrl ?? tpl?.consoleUrl ?? (isPacky ? PACKYCODE_CONSOLE_URL : '')).trim();
  const rawBalanceUserId = String(incoming?.balanceUserId ?? '').trim().slice(0, 40);

  const clean = {
    id,
    name: id === 'agy' ? 'Antigravity' : String(incoming?.name ?? tpl?.name ?? id).trim().slice(0, 40) || id,
    builtin: id === 'agy',
    templateId: incoming?.templateId || tpl?.id || 'custom',
    kind: isSubscription ? 'subscription' : 'payg',
    cli,
    enabled: incoming?.enabled !== false,
    defaultBaseUrl,
    baseUrl: id === 'agy' ? '' : normalizeCustomBaseUrl(defaultBaseUrl, incoming?.baseUrl),
    wireApi: normalizeWireApi(incoming?.wireApi, fallbackWire),
    tokenGroup: id === 'agy' ? '' : rawTokenGroup,
    consoleUrl: id === 'agy' ? '' : rawConsoleUrl,
    balanceUserId: id === 'agy' ? '' : rawBalanceUserId,
    endpointFailover:
      id === 'agy'
        ? false
        : typeof incoming?.endpointFailover === 'boolean'
          ? incoming.endpointFailover
          : Boolean(tpl?.endpointFailover || isPacky),
    disableGitInstructions:
      typeof incoming?.disableGitInstructions === 'boolean' ? incoming.disableGitInstructions : true,
    disable1mContext: Boolean(incoming?.disable1mContext),
    defaultModel: String(incoming?.defaultModel ?? '').trim(),
    quotaGroupOverride: id === 'agy' ? String(incoming?.quotaGroupOverride ?? '').trim() : '',
    timeoutSec: Number.isFinite(Number(incoming?.timeoutSec))
      ? Math.min(1800, Math.max(30, Math.round(Number(incoming.timeoutSec))))
      : 300,
    planSandbox: incoming?.planSandbox === 'read-only' ? 'read-only' : 'read-only',
    implementSandbox: incoming?.implementSandbox === 'read-only' ? 'read-only' : 'workspace-write',
    rotationMode: incoming?.rotationMode === 'round_robin' ? 'round_robin' : 'ordered',
    fetchedModels: Array.isArray(incoming?.fetchedModels)
      ? [...new Set(incoming.fetchedModels.map((m) => String(m).trim()).filter(Boolean))]
      : [],
    selectedModels: Array.isArray(incoming?.selectedModels)
      ? [...new Set(incoming.selectedModels.map((m) => String(m).trim()).filter(Boolean))]
      : [],
    modelsFetchedAt: incoming?.modelsFetchedAt || null,
  };
  return clean;
}

function deepMergeConfig(base, incoming) {
  if (!incoming || typeof incoming !== 'object') return base;
  const out = structuredClone(base);

  if (incoming.providers && typeof incoming.providers === 'object') {
    const nextProviders = {
      agy: sanitizeProviderRecord('agy', incoming.providers.agy || out.providers.agy),
    };
    for (const [id, raw] of Object.entries(incoming.providers)) {
      if (id === 'agy' || !raw || typeof raw !== 'object') continue;
      nextProviders[id] = sanitizeProviderRecord(id, raw);
    }
    out.providers = nextProviders;
  }

  if (incoming.routing && typeof incoming.routing === 'object') {
    for (const stage of ['plan', 'implement']) {
      if (Array.isArray(incoming.routing[stage])) {
        out.routing[stage] = incoming.routing[stage]
          .filter((item) => item && typeof item === 'object' && out.providers[item.providerId])
          .map((item) => ({
            id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `${stage}-${randomUUID().slice(0, 8)}`,
            providerId: item.providerId,
            model: String(item.model ?? '').trim(),
            label: String(item.label ?? '').trim() || out.providers[item.providerId].name,
            enabled: item.enabled !== false,
            quotaGroup: String(item.quotaGroup ?? '').trim(),
            runner: normalizeSlotRunner(item.runner),
          }));
      }
    }
  }

  if (incoming.failover && typeof incoming.failover === 'object') {
    const num = (v, fallback, min, max) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    out.failover = {
      agyReservePercent: num(incoming.failover.agyReservePercent, out.failover.agyReservePercent, 0, 50),
      agyUsageCacheSec: num(incoming.failover.agyUsageCacheSec, out.failover.agyUsageCacheSec, 30, 3600),
      rateLimitCooldownSec: num(incoming.failover.rateLimitCooldownSec, out.failover.rateLimitCooldownSec, 5, 3600),
      networkCooldownSec: num(incoming.failover.networkCooldownSec, out.failover.networkCooldownSec, 5, 1800),
      quotaExhaustedCooldownSec: num(incoming.failover.quotaExhaustedCooldownSec, out.failover.quotaExhaustedCooldownSec, 60, 86400),
      maxProviderSwitches: num(incoming.failover.maxProviderSwitches, out.failover.maxProviderSwitches, 1, 10),
      maxKeyRetriesPerProvider: num(incoming.failover.maxKeyRetriesPerProvider, out.failover.maxKeyRetriesPerProvider, 1, 10),
      maxReviewRounds: num(incoming.failover.maxReviewRounds, out.failover.maxReviewRounds, 1, 5),
    };
  }

  if (incoming.cliPaths && typeof incoming.cliPaths === 'object') {
    for (const cli of Object.keys(out.cliPaths)) {
      if (typeof incoming.cliPaths[cli] === 'string') {
        out.cliPaths[cli] = incoming.cliPaths[cli].trim();
      }
    }
  }

  if (incoming.updater && typeof incoming.updater === 'object') {
    const rawRepo = String(incoming.updater.repo ?? '').trim();
    const defRepo = out.updater.defaultRepo;
    out.updater = {
      ...out.updater,
      repo: rawRepo.toLowerCase() === defRepo.toLowerCase() ? '' : rawRepo,
      channel: incoming.updater.channel === 'prerelease' ? 'prerelease' : 'stable',
    };
  }

  if (typeof incoming.uiLanguage === 'string' && VALID_LANGUAGES.has(incoming.uiLanguage)) {
    out.uiLanguage = incoming.uiLanguage;
  }

  if (incoming.logging && typeof incoming.logging === 'object') {
    out.logging = normalizeLoggingConfig(incoming.logging, out.logging);
  }

  if (Array.isArray(incoming.triggers)) {
    out.triggers = normalizeTriggers(incoming.triggers);
  }

  out.schemaVersion = CONFIG_SCHEMA_VERSION;
  return out;
}

async function writeJsonAtomic(filePath, data, mode = 0o600) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  await writeFile(tmpPath, payload, { encoding: 'utf8', mode });
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
  await unlink(tmpPath).catch(() => {});
  throw lastErr;
}

async function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class SchedulerStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = join(dataDir, 'config.json');
    this.secretsPath = join(dataDir, 'secrets.json');
    this.runsPath = join(dataDir, 'runs.json');
    this.config = createDefaultConfig();
    this.secrets = createDefaultSecrets();
    this.runs = [];
    this.providerCooldowns = new Map();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    const rawConfig = await readJsonSafe(this.configPath, null);
    this.config = deepMergeConfig(createDefaultConfig(), rawConfig);

    const rawSecrets = await readJsonSafe(this.secretsPath, null);
    if (rawSecrets && typeof rawSecrets === 'object') {
      const keys = {};
      for (const [pid, arr] of Object.entries(rawSecrets.keys || {})) {
        if (Array.isArray(arr)) keys[pid] = arr;
      }
      const balanceCredentials = {};
      for (const [pid, cred] of Object.entries(rawSecrets.balanceCredentials || {})) {
        if (cred && typeof cred === 'object' && typeof cred.systemAccessToken === 'string' && cred.systemAccessToken.trim()) {
          balanceCredentials[pid] = { systemAccessToken: cred.systemAccessToken.trim() };
        }
      }
      this.secrets = {
        schemaVersion: 1,
        keys,
        roundRobinCursor: { ...(rawSecrets.roundRobinCursor || {}) },
        balanceCredentials,
      };
    }

    const rawRuns = await readJsonSafe(this.runsPath, []);
    this.runs = Array.isArray(rawRuns) ? rawRuns.slice(-MAX_RUN_HISTORY) : [];

    if (!existsSync(this.configPath)) {
      await this.saveConfig();
    }
  }

  _enqueue(fn) {
    this._writeQueue = this._writeQueue.then(fn, fn);
    return this._writeQueue;
  }

  async saveConfig() {
    return this._enqueue(() => writeJsonAtomic(this.configPath, this.config, 0o644));
  }

  async saveSecrets() {
    return this._enqueue(() => writeJsonAtomic(this.secretsPath, this.secrets, 0o600));
  }

  async saveRuns() {
    return this._enqueue(() => writeJsonAtomic(this.runsPath, this.runs, 0o644));
  }

  getAllSecretValues() {
    const list = [];
    for (const pool of Object.values(this.secrets.keys)) {
      for (const item of pool || []) {
        if (item?.secret) list.push(item.secret);
      }
    }
    for (const cred of Object.values(this.secrets.balanceCredentials || {})) {
      if (cred?.systemAccessToken) list.push(cred.systemAccessToken);
    }
    return list;
  }

  getConfig() {
    return structuredClone(this.config);
  }

  exportSafeConfig(pluginVersion = '1.0.0') {
    return {
      format: BACKUP_FORMAT,
      schemaVersion: CONFIG_SCHEMA_VERSION,
      pluginVersion: String(pluginVersion || '1.0.0'),
      exportedAt: new Date().toISOString(),
      config: deepMergeConfig(createDefaultConfig(), this.config),
    };
  }

  _validateBackupPayload(raw, currentPluginVersion = '1.0.0') {
    const paramErr = () => new Error('配置参数错误');
    const versionErr = () => new Error('低版本插件无法导入高版本插件配置');

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw paramErr();
    if (raw.format !== BACKUP_FORMAT) throw paramErr();
    if (typeof raw.pluginVersion !== 'string' || !SEMVER_EXACT.test(raw.pluginVersion.trim())) {
      throw paramErr();
    }

    // Strict version guard: lower plugin version cannot import higher plugin version backup
    if (compareSemver(raw.pluginVersion.trim(), currentPluginVersion) > 0) {
      throw versionErr();
    }

    const cfg = raw.config;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw paramErr();
    if (typeof cfg.schemaVersion !== 'number' || !Number.isInteger(cfg.schemaVersion) || cfg.schemaVersion < 1) {
      throw paramErr();
    }
    if (cfg.schemaVersion > CONFIG_SCHEMA_VERSION) throw versionErr();

    // Reject accidental secret leakage inside backup payload
    const rawStr = JSON.stringify(cfg);
    if (/sk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{12,}/u.test(rawStr)) {
      throw paramErr();
    }

    // Validate providers
    if (!cfg.providers || typeof cfg.providers !== 'object' || Array.isArray(cfg.providers)) throw paramErr();
    if (!cfg.providers.agy || typeof cfg.providers.agy !== 'object') throw paramErr();

    const seenNames = new Set();
    for (const [id, p] of Object.entries(cfg.providers)) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw paramErr();
      if ('secret' in p || 'apiKey' in p || 'keys' in p || 'systemAccessToken' in p) throw paramErr();
      if (typeof p.name !== 'string' || !p.name.trim() || p.name.trim().length > 40) throw paramErr();
      const nameKey = p.name.trim().toLowerCase();
      if (seenNames.has(nameKey)) throw paramErr();
      seenNames.add(nameKey);

      if (typeof p.cli !== 'string' || !VALID_PROVIDER_CLIS.has(p.cli)) throw paramErr();
      if (id === 'agy' && p.cli !== 'agy') throw paramErr();
      if (id !== 'agy' && p.cli === 'agy') throw paramErr();

      const expectedKind = p.cli === 'agy' || p.cli === 'opencode' ? 'subscription' : 'payg';
      if (p.kind !== expectedKind) throw paramErr();

      if (typeof p.wireApi !== 'string' || !VALID_WIRE_APIS.has(p.wireApi)) throw paramErr();

      if (p.baseUrl !== undefined && p.baseUrl !== '') {
        if (typeof p.baseUrl !== 'string') throw paramErr();
        try {
          const parsedUrl = new URL(p.baseUrl.trim());
          if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw paramErr();
        } catch {
          throw paramErr();
        }
        if (isPackyConsoleUrl(p.baseUrl)) throw paramErr();
      }
      if (p.consoleUrl !== undefined && p.consoleUrl !== '') {
        if (typeof p.consoleUrl !== 'string') throw paramErr();
        try {
          const parsedConsole = new URL(p.consoleUrl.trim());
          if (parsedConsole.protocol !== 'http:' && parsedConsole.protocol !== 'https:') throw paramErr();
        } catch {
          throw paramErr();
        }
      }
      if (p.tokenGroup !== undefined && (typeof p.tokenGroup !== 'string' || p.tokenGroup.length > 40)) {
        throw paramErr();
      }
      if (p.balanceUserId !== undefined && (typeof p.balanceUserId !== 'string' || p.balanceUserId.length > 40)) {
        throw paramErr();
      }
      if (p.endpointFailover !== undefined && typeof p.endpointFailover !== 'boolean') throw paramErr();
      if (p.disableGitInstructions !== undefined && typeof p.disableGitInstructions !== 'boolean') throw paramErr();
      if (p.disable1mContext !== undefined && typeof p.disable1mContext !== 'boolean') throw paramErr();

      if (p.timeoutSec !== undefined) {
        if (typeof p.timeoutSec !== 'number' || !Number.isFinite(p.timeoutSec) || p.timeoutSec < 30 || p.timeoutSec > 1800) {
          throw paramErr();
        }
      }
      if (p.planSandbox !== undefined && p.planSandbox !== 'read-only') throw paramErr();
      if (p.implementSandbox !== undefined && p.implementSandbox !== 'workspace-write' && p.implementSandbox !== 'read-only') {
        throw paramErr();
      }
      if (p.rotationMode !== undefined && p.rotationMode !== 'ordered' && p.rotationMode !== 'round_robin') {
        throw paramErr();
      }
      if (p.fetchedModels !== undefined && !Array.isArray(p.fetchedModels)) throw paramErr();
      if (p.selectedModels !== undefined && !Array.isArray(p.selectedModels)) throw paramErr();
    }

    // Validate routing
    if (!cfg.routing || typeof cfg.routing !== 'object' || Array.isArray(cfg.routing)) throw paramErr();
    for (const stage of ['plan', 'implement']) {
      if (!Array.isArray(cfg.routing[stage])) throw paramErr();
      for (const slot of cfg.routing[stage]) {
        if (!slot || typeof slot !== 'object' || Array.isArray(slot)) throw paramErr();
        if (typeof slot.providerId !== 'string' || !cfg.providers[slot.providerId]) throw paramErr();
        if (slot.model !== undefined && typeof slot.model !== 'string') throw paramErr();
        if (slot.label !== undefined && typeof slot.label !== 'string') throw paramErr();
        if (slot.runner !== undefined && (typeof slot.runner !== 'string' || !VALID_SLOT_RUNNERS.has(slot.runner))) {
          throw paramErr();
        }
      }
    }

    // Validate failover bounds
    if (!cfg.failover || typeof cfg.failover !== 'object' || Array.isArray(cfg.failover)) throw paramErr();
    const bounds = {
      agyReservePercent: [0, 50],
      agyUsageCacheSec: [30, 3600],
      rateLimitCooldownSec: [5, 3600],
      networkCooldownSec: [5, 1800],
      quotaExhaustedCooldownSec: [60, 86400],
      maxProviderSwitches: [1, 10],
      maxKeyRetriesPerProvider: [1, 10],
      maxReviewRounds: [1, 5],
    };
    for (const [k, [min, max]] of Object.entries(bounds)) {
      if (cfg.failover[k] !== undefined) {
        const v = cfg.failover[k];
        if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw paramErr();
      }
    }

    // Validate cliPaths if present
    if (cfg.cliPaths !== undefined) {
      if (!cfg.cliPaths || typeof cfg.cliPaths !== 'object' || Array.isArray(cfg.cliPaths)) throw paramErr();
      for (const [cliId, pVal] of Object.entries(cfg.cliPaths)) {
        if (!VALID_CLIS.has(cliId) || typeof pVal !== 'string') throw paramErr();
        if (pVal.trim() && !validateConfiguredCliPath(pVal).ok) throw paramErr();
      }
    }

    // Validate updater if present
    if (cfg.updater !== undefined) {
      if (!cfg.updater || typeof cfg.updater !== 'object' || Array.isArray(cfg.updater)) throw paramErr();
      if (cfg.updater.repo !== undefined) {
        if (typeof cfg.updater.repo !== 'string') throw paramErr();
        if (cfg.updater.repo.trim() && !parseGithubRepo(cfg.updater.repo)) throw paramErr();
      }
    }

    // Validate uiLanguage if present
    if (cfg.uiLanguage !== undefined && (typeof cfg.uiLanguage !== 'string' || !VALID_LANGUAGES.has(cfg.uiLanguage))) {
      throw paramErr();
    }

    // Validate logging if present
    if (cfg.logging !== undefined) {
      if (!cfg.logging || typeof cfg.logging !== 'object' || Array.isArray(cfg.logging)) throw paramErr();
      const lg = cfg.logging;
      if (lg.enabled !== undefined && typeof lg.enabled !== 'boolean') throw paramErr();
      if (lg.level !== undefined && (typeof lg.level !== 'string' || !VALID_LOG_LEVELS.has(lg.level))) throw paramErr();
      if (lg.retentionHours !== undefined) {
        if (
          typeof lg.retentionHours !== 'number' ||
          !Number.isInteger(lg.retentionHours) ||
          lg.retentionHours < MIN_LOG_RETENTION_HOURS ||
          lg.retentionHours > MAX_LOG_RETENTION_HOURS
        ) {
          throw paramErr();
        }
      }
      if (lg.dir !== undefined && (typeof lg.dir !== 'string' || !isValidLogDir(lg.dir))) throw paramErr();
    }

    // Validate triggers if present
    if (cfg.triggers !== undefined) {
      if (!Array.isArray(cfg.triggers) || cfg.triggers.length > MAX_TRIGGER_COUNT) throw paramErr();
      const seenPhrases = new Set();
      for (const item of cfg.triggers) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw paramErr();
        if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw paramErr();
        if (item.builtin !== undefined && typeof item.builtin !== 'boolean') throw paramErr();
        let validPhrase;
        try {
          validPhrase = validateTriggerPhrase(item.phrase);
        } catch {
          throw paramErr();
        }
        const key = validPhrase.toLowerCase();
        if (seenPhrases.has(key)) throw paramErr();
        seenPhrases.add(key);
      }
    }

    return cfg;
  }

  async addTrigger(rawPhrase) {
    const phrase = validateTriggerPhrase(rawPhrase);
    const list = normalizeTriggers(this.config.triggers);
    if (list.length >= MAX_TRIGGER_COUNT) {
      throw new Error(`最多可配置 ${MAX_TRIGGER_COUNT} 个触发词`);
    }
    const lower = phrase.toLowerCase();
    if (list.some((t) => t.phrase.toLowerCase() === lower)) {
      throw new Error(`触发词「${phrase}」已存在`);
    }
    const entry = {
      id: `trg-${randomUUID().slice(0, 8)}`,
      phrase,
      enabled: true,
      builtin: false,
    };
    this.config.triggers = [...list, entry];
    await this.saveConfig();
    return structuredClone(this.config.triggers);
  }

  async toggleTrigger(id, enabled) {
    const list = normalizeTriggers(this.config.triggers);
    const item = list.find((t) => t.id === id);
    if (!item) throw new Error('触发词不存在');
    item.enabled = Boolean(enabled);
    this.config.triggers = list;
    await this.saveConfig();
    return structuredClone(this.config.triggers);
  }

  async deleteTrigger(id) {
    if (id === DEFAULT_TRIGGER_ID) {
      throw new Error('默认触发词「Model Scheduler」不可删除');
    }
    const list = normalizeTriggers(this.config.triggers);
    const next = list.filter((t) => t.id !== id);
    if (next.length === list.length) throw new Error('触发词不存在');
    this.config.triggers = next;
    await this.saveConfig();
    return structuredClone(this.config.triggers);
  }

  async updateLogging(patch = {}) {
    if (!patch || typeof patch !== 'object') throw new Error('配置参数错误');
    if (patch.dir !== undefined && !isValidLogDir(patch.dir)) {
      throw new Error('日志目录必须为空（默认路径）或合法的本机绝对路径');
    }
    if (patch.level !== undefined && !VALID_LOG_LEVELS.has(String(patch.level).toLowerCase())) {
      throw new Error('日志等级仅支持 info / warn / error');
    }
    this.config.logging = normalizeLoggingConfig(patch, this.config.logging);
    await this.saveConfig();
    return structuredClone(this.config.logging);
  }

  async updateUiLanguage(language) {
    if (typeof language !== 'string' || !VALID_LANGUAGES.has(language)) {
      throw new Error('配置参数错误');
    }
    this.config.uiLanguage = language;
    await this.saveConfig();
    return this.getConfig();
  }

  async importSafeConfig(raw, { currentPluginVersion = '1.0.0' } = {}) {
    const validatedConfig = this._validateBackupPayload(raw, currentPluginVersion);
    this.config = deepMergeConfig(createDefaultConfig(), validatedConfig);
    await this.saveConfig();
    return this.getConfig();
  }

  // ---- Dynamic Provider CRUD with Unique Name Validation ----

  validateProviderName(rawName, excludeId = '') {
    const trimmed = String(rawName ?? '').trim();
    if (!trimmed) throw new Error('渠道名称不能为空');
    if (trimmed.length > 40) throw new Error('渠道名称不能超过 40 个字符');
    const lower = trimmed.toLowerCase();
    for (const p of Object.values(this.config.providers)) {
      if (excludeId && p.id === excludeId) continue;
      if (String(p.name ?? '').trim().toLowerCase() === lower) {
        throw new Error(`渠道名称「${trimmed}」已存在，请使用其他名称`);
      }
    }
    return trimmed;
  }

  async addProvider({
    templateId = 'custom',
    name,
    baseUrl = '',
    wireApi,
    cli,
    tokenGroup,
    consoleUrl,
    endpointFailover,
    timeoutSec = 300,
  } = {}) {
    const tpl = templateId && templateId !== 'custom' ? findProviderTemplate(templateId) : null;
    const validName = this.validateProviderName(name || tpl?.name || '');
    assertNotPackyConsoleUrl(baseUrl);

    const baseSlug = tpl?.id || slugifyId(validName);
    let id = baseSlug;
    let suffix = 2;
    while (this.config.providers[id]) {
      id = `${baseSlug}-${suffix++}`;
    }

    const effectiveCli = tpl?.kind === 'subscription' ? tpl.cli : normalizeCli(cli, tpl?.cli || 'auto');
    if (effectiveCli === 'agy') {
      throw new Error('Antigravity 为内置唯一渠道，无需重复添加');
    }

    const defaultBaseUrl = tpl?.defaultBaseUrl || '';
    const defaultWire = tpl?.wireApi || (effectiveCli === 'claude' ? 'anthropic' : 'chat');
    const provider = sanitizeProviderRecord(id, {
      name: validName,
      templateId: tpl?.id || 'custom',
      cli: effectiveCli,
      defaultBaseUrl,
      baseUrl,
      wireApi: normalizeWireApi(wireApi, defaultWire),
      tokenGroup: tokenGroup ?? tpl?.tokenGroup ?? '',
      consoleUrl: consoleUrl ?? tpl?.consoleUrl ?? '',
      endpointFailover: endpointFailover ?? tpl?.endpointFailover,
      defaultModel: '',
      timeoutSec,
      enabled: true,
    });

    this.config.providers[id] = provider;
    if (provider.kind === 'payg' && !Array.isArray(this.secrets.keys[id])) {
      this.secrets.keys[id] = [];
    }
    await this.saveConfig();
    if (provider.kind === 'payg') await this.saveSecrets();
    return structuredClone(provider);
  }

  async updateProvider(providerId, patch) {
    const current = this.config.providers[providerId];
    if (!current) throw new Error(`Unknown provider: ${providerId}`);
    const clean = { ...patch };
    delete clean.apiKey;
    delete clean.secret;
    delete clean.keys;
    delete clean.systemAccessToken;
    delete clean.id;
    delete clean.builtin;
    delete clean.defaultBaseUrl;

    if (current.builtin) {
      delete clean.name;
      delete clean.cli;
      delete clean.kind;
      delete clean.baseUrl;
    } else {
      if ('name' in clean) {
        clean.name = this.validateProviderName(clean.name, providerId);
      }
      if ('cli' in clean) {
        const nextCli = normalizeCli(clean.cli, current.cli);
        if (nextCli === 'agy') throw new Error('自定义渠道不可绑定内置 agy CLI');
        clean.cli = nextCli;
        clean.kind = nextCli === 'opencode' ? 'subscription' : 'payg';
      }
      if ('baseUrl' in clean) {
        assertNotPackyConsoleUrl(clean.baseUrl);
        clean.baseUrl = normalizeCustomBaseUrl(current.defaultBaseUrl, clean.baseUrl);
      }
    }

    if ('wireApi' in clean) {
      clean.wireApi = normalizeWireApi(clean.wireApi, current.wireApi);
    }

    this.config.providers[providerId] = sanitizeProviderRecord(providerId, { ...current, ...clean });
    await this.saveConfig();
    return structuredClone(this.config.providers[providerId]);
  }

  async deleteProvider(providerId) {
    const current = this.config.providers[providerId];
    if (!current) throw new Error(`Unknown provider: ${providerId}`);
    if (current.builtin || providerId === 'agy') {
      throw new Error('内置 Antigravity 渠道不可删除');
    }
    delete this.config.providers[providerId];
    for (const stage of ['plan', 'implement']) {
      this.config.routing[stage] = (this.config.routing[stage] || []).filter((s) => s.providerId !== providerId);
    }
    delete this.secrets.keys[providerId];
    delete this.secrets.roundRobinCursor[providerId];
    if (this.secrets.balanceCredentials) {
      delete this.secrets.balanceCredentials[providerId];
    }
    await this.saveConfig();
    await this.saveSecrets();
    return this.getConfig();
  }

  // ---- Balance Query Credentials (New-API / PackyCode System Access Token in secrets.json) ----

  getBalanceAuth(providerId) {
    const provider = this.config.providers[providerId];
    if (!provider) return null;
    const token = this.secrets.balanceCredentials?.[providerId]?.systemAccessToken || '';
    const userId = String(provider.balanceUserId ?? '').trim();
    const consoleUrl = String(provider.consoleUrl ?? '').trim();
    if (!token && !userId) return null;
    return { consoleUrl, systemAccessToken: token, userId };
  }

  getPublicBalanceAuth() {
    const out = {};
    for (const [pid, p] of Object.entries(this.config.providers)) {
      if (p.kind !== 'payg') continue;
      const token = this.secrets.balanceCredentials?.[pid]?.systemAccessToken || '';
      const userId = String(p.balanceUserId ?? '').trim();
      const consoleUrl = String(p.consoleUrl ?? '').trim();
      out[pid] = {
        configured: Boolean(token && userId),
        hasToken: Boolean(token),
        maskedToken: token ? maskKey(token) : '',
        userId,
        consoleUrl,
      };
    }
    return out;
  }

  async setBalanceCredentials(providerId, { systemAccessToken, userId, consoleUrl } = {}) {
    const provider = this.config.providers[providerId];
    if (!provider || provider.kind !== 'payg') {
      throw new Error(`Provider "${providerId}" does not support console balance credentials.`);
    }
    if (!this.secrets.balanceCredentials) this.secrets.balanceCredentials = {};
    let secretsDirty = false;
    if (typeof systemAccessToken === 'string') {
      const trimmed = systemAccessToken.trim();
      if (trimmed) {
        if (trimmed.length < 6) throw new Error('System Access Token is too short.');
        this.secrets.balanceCredentials[providerId] = { systemAccessToken: trimmed };
        secretsDirty = true;
      }
    }
    const patch = {};
    if (typeof userId === 'string') patch.balanceUserId = userId.trim().slice(0, 40);
    if (typeof consoleUrl === 'string') {
      const trimmedUrl = consoleUrl.trim();
      if (trimmedUrl) {
        let parsed;
        try {
          parsed = new URL(/^https?:\/\//iu.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`);
        } catch {
          throw new Error('控制台地址格式无效');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('控制台地址仅支持 http/https');
        }
        patch.consoleUrl = parsed.origin;
      } else {
        patch.consoleUrl = '';
      }
    }
    if (Object.keys(patch).length > 0) {
      await this.updateProvider(providerId, patch);
    }
    if (secretsDirty) {
      await this.saveSecrets();
    }
    return this.getPublicBalanceAuth()[providerId];
  }

  async clearBalanceCredentials(providerId) {
    const provider = this.config.providers[providerId];
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);
    if (this.secrets.balanceCredentials?.[providerId]) {
      delete this.secrets.balanceCredentials[providerId];
      await this.saveSecrets();
    }
    if (provider.balanceUserId) {
      await this.updateProvider(providerId, { balanceUserId: '' });
    }
    return this.getPublicBalanceAuth()[providerId] || { configured: false, hasToken: false, maskedToken: '', userId: '', consoleUrl: '' };
  }

  async updateRouting(routingPatch, failoverPatch) {
    this.config = deepMergeConfig(this.config, {
      routing: routingPatch ?? this.config.routing,
      failover: failoverPatch ?? this.config.failover,
    });
    await this.saveConfig();
    return {
      routing: structuredClone(this.config.routing),
      failover: structuredClone(this.config.failover),
    };
  }

  async setCliPath(cliId, absolutePath) {
    if (!(cliId in this.config.cliPaths)) throw new Error(`Unknown CLI: ${cliId}`);
    this.config.cliPaths[cliId] = String(absolutePath ?? '').trim();
    await this.saveConfig();
    return structuredClone(this.config.cliPaths);
  }

  async updateUpdater(patch = {}) {
    const rawRepo = String(patch.repo ?? this.config.updater.repo ?? '').trim();
    const defRepo = this.config.updater.defaultRepo;
    this.config.updater = {
      ...this.config.updater,
      repo: rawRepo.toLowerCase() === defRepo.toLowerCase() ? '' : rawRepo,
      channel: patch.channel === 'prerelease' ? 'prerelease' : 'stable',
    };
    await this.saveConfig();
    return structuredClone(this.config.updater);
  }

  // ---- Pay-as-you-go & Single-Key OpenCode Go Key Management (never exposed to LLM) ----

  _requireKeyPool(providerId) {
    const provider = this.config.providers[providerId];
    if (!provider || provider.cli === 'agy') {
      throw new Error(`Provider "${providerId}" uses official Antigravity CLI OAuth login and does not accept API keys.`);
    }
    if (provider.kind !== 'payg' && provider.cli !== 'opencode') {
      throw new Error(`Provider "${providerId}" uses official subscription CLI login and does not support API key storage.`);
    }
    if (!Array.isArray(this.secrets.keys[providerId])) {
      this.secrets.keys[providerId] = [];
    }
    return { pool: this.secrets.keys[providerId], provider };
  }

  _requirePaygPool(providerId) {
    return this._requireKeyPool(providerId).pool;
  }

  getPublicKeys(providerId) {
    const now = Date.now();
    const mapPool = (pool = []) =>
      pool.map((item, index) => {
        const cooldownMs = item.cooldownUntil ? Math.max(0, Date.parse(item.cooldownUntil) - now) : 0;
        const effectiveStatus = item.status === 'cooldown' && cooldownMs === 0 ? 'healthy' : item.status;
        return {
          id: item.id,
          index: index + 1,
          label: item.label,
          masked: maskKey(item.secret),
          enabled: item.enabled !== false,
          status: effectiveStatus || 'unknown',
          cooldownUntil: cooldownMs > 0 ? item.cooldownUntil : null,
          cooldownRemainingSec: Math.ceil(cooldownMs / 1000),
          lastLatencyMs: item.lastLatencyMs ?? null,
          lastCheckedAt: item.lastCheckedAt ?? null,
          lastError: item.lastError ?? '',
          successCount: item.successCount ?? 0,
          failCount: item.failCount ?? 0,
          createdAt: item.createdAt,
        };
      });

    if (providerId) {
      return mapPool(this.secrets.keys[providerId] || []);
    }
    const all = {};
    for (const p of Object.values(this.config.providers)) {
      if (p.kind === 'payg' || p.cli === 'opencode') {
        all[p.id] = mapPool(this.secrets.keys[p.id] || []);
      }
    }
    return all;
  }

  async addKey(providerId, { label, secret }) {
    const { pool, provider } = this._requireKeyPool(providerId);
    if (provider.cli === 'opencode' && pool.length >= 1) {
      throw new Error('OpenCode Go 为单账号订阅通道，最多仅支持配置 1 把个人 API Key（更换请先删除旧 Key）');
    }
    const trimmed = String(secret ?? '').trim();
    if (trimmed.length < 8) throw new Error('API Key is too short.');
    const duplicate = pool.find((k) => k.secret === trimmed);
    if (duplicate) throw new Error(`This API Key already exists (${duplicate.label}).`);

    const pName = this.config.providers[providerId]?.name || providerId;
    const entry = {
      id: `key-${randomUUID().slice(0, 8)}`,
      label: String(label ?? '').trim() || `${pName} Key #${pool.length + 1}`,
      secret: trimmed,
      enabled: true,
      status: 'unknown',
      cooldownUntil: null,
      lastLatencyMs: null,
      lastCheckedAt: null,
      lastError: '',
      successCount: 0,
      failCount: 0,
      createdAt: new Date().toISOString(),
    };
    pool.push(entry);
    await this.saveSecrets();
    return { added: this.getPublicKeys(providerId).at(-1), wasFirst: pool.length === 1 };
  }

  async bulkImportKeys(providerId, rawText) {
    const { pool, provider } = this._requireKeyPool(providerId);
    if (provider.cli === 'opencode') {
      throw new Error('OpenCode Go 为单账号订阅通道，不支持批量导入多把 Key');
    }
    const wasEmpty = pool.length === 0;
    const pName = this.config.providers[providerId]?.name || providerId;
    const lines = String(rawText ?? '')
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    let addedCount = 0;
    let skippedCount = 0;
    for (const line of lines) {
      let label = '';
      let secret = line;
      const sepMatch = /^([^|,]{1,40})\s*[|,]\s*(\S+)$/u.exec(line);
      if (sepMatch) {
        label = sepMatch[1].trim();
        secret = sepMatch[2].trim();
      }
      if (secret.length < 8 || pool.some((k) => k.secret === secret)) {
        skippedCount++;
        continue;
      }
      pool.push({
        id: `key-${randomUUID().slice(0, 8)}`,
        label: label || `${pName} Key #${pool.length + 1}`,
        secret,
        enabled: true,
        status: 'unknown',
        cooldownUntil: null,
        lastLatencyMs: null,
        lastCheckedAt: null,
        lastError: '',
        successCount: 0,
        failCount: 0,
        createdAt: new Date().toISOString(),
      });
      addedCount++;
    }
    if (addedCount > 0) await this.saveSecrets();
    return { addedCount, skippedCount, wasFirst: wasEmpty && addedCount > 0 };
  }

  async updateKeyMeta(providerId, keyId, patch) {
    const pool = this._requirePaygPool(providerId);
    const item = pool.find((k) => k.id === keyId);
    if (!item) throw new Error('Key not found.');
    if (typeof patch.label === 'string' && patch.label.trim()) item.label = patch.label.trim().slice(0, 60);
    if (typeof patch.enabled === 'boolean') item.enabled = patch.enabled;
    if (patch.resetState) {
      item.status = 'unknown';
      item.cooldownUntil = null;
      item.lastError = '';
    }
    await this.saveSecrets();
    return this.getPublicKeys(providerId);
  }

  async moveKey(providerId, keyId, direction) {
    const pool = this._requirePaygPool(providerId);
    const idx = pool.findIndex((k) => k.id === keyId);
    if (idx === -1) throw new Error('Key not found.');
    const target = direction === 'up' ? idx - 1 : idx + 1;
    if (target < 0 || target >= pool.length) return this.getPublicKeys(providerId);
    [pool[idx], pool[target]] = [pool[target], pool[idx]];
    await this.saveSecrets();
    return this.getPublicKeys(providerId);
  }

  async reorderKeys(providerId, orderedKeyIds = []) {
    const pool = this._requirePaygPool(providerId);
    if (!Array.isArray(orderedKeyIds) || orderedKeyIds.length === 0) {
      return this.getPublicKeys(providerId);
    }
    const byId = new Map(pool.map((k) => [k.id, k]));
    const next = [];
    const seen = new Set();
    for (const id of orderedKeyIds) {
      if (byId.has(id) && !seen.has(id)) {
        next.push(byId.get(id));
        seen.add(id);
      }
    }
    // Preserve any keys not explicitly listed (defensive)
    for (const k of pool) {
      if (!seen.has(k.id)) next.push(k);
    }
    this.secrets.keys[providerId] = next;
    await this.saveSecrets();
    return this.getPublicKeys(providerId);
  }

  async deleteKey(providerId, keyId) {
    const pool = this._requirePaygPool(providerId);
    const next = pool.filter((k) => k.id !== keyId);
    if (next.length === pool.length) throw new Error('Key not found.');
    this.secrets.keys[providerId] = next;
    await this.saveSecrets();
    return this.getPublicKeys(providerId);
  }

  getSecretKeyById(providerId, keyId) {
    const pool = this.secrets.keys[providerId] || [];
    return pool.find((k) => k.id === keyId) || null;
  }

  selectCandidateKeys(providerId, now = Date.now()) {
    const pool = this.secrets.keys[providerId] || [];
    const mode = this.config.providers[providerId]?.rotationMode || 'ordered';
    const available = pool.filter((item) => {
      if (item.enabled === false) return false;
      if (item.status === 'invalid') return false;
      if (item.cooldownUntil && Date.parse(item.cooldownUntil) > now) return false;
      if (item.status === 'exhausted' && !item.cooldownUntil) return false;
      return true;
    });
    if (available.length <= 1 || mode !== 'round_robin') return available;
    const cursor = (this.secrets.roundRobinCursor[providerId] || 0) % available.length;
    this.secrets.roundRobinCursor[providerId] = (cursor + 1) % available.length;
    return [...available.slice(cursor), ...available.slice(0, cursor)];
  }

  async recordKeyOutcome(providerId, keyId, { ok, latencyMs, failure }) {
    const pool = this.secrets.keys[providerId] || [];
    const item = pool.find((k) => k.id === keyId);
    if (!item) return;
    item.lastCheckedAt = new Date().toISOString();
    if (Number.isFinite(latencyMs)) item.lastLatencyMs = Math.round(latencyMs);

    if (ok) {
      item.status = 'healthy';
      item.cooldownUntil = null;
      item.lastError = '';
      item.successCount = (item.successCount || 0) + 1;
    } else {
      item.failCount = (item.failCount || 0) + 1;
      item.lastError = safeShortMessage(failure?.summary || 'Request failed', this.getAllSecretValues(), 140);
      if (failure?.penalizeKey) {
        if (failure.keyStatus) item.status = failure.keyStatus;
        if (failure.resetAt) {
          item.cooldownUntil = failure.resetAt;
        } else if (failure.cooldownMs > 0) {
          item.cooldownUntil = new Date(Date.now() + failure.cooldownMs).toISOString();
        }
      }
    }
    await this.saveSecrets();
  }

  // ---- Provider-level transient cooldowns ----

  setProviderCooldown(slotOrProviderKey, { status = 'cooldown', resetAt = null, cooldownMs = 0, reason = '' }) {
    const until = resetAt || (cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null);
    this.providerCooldowns.set(slotOrProviderKey, {
      status,
      until,
      reason: safeShortMessage(reason, this.getAllSecretValues(), 140),
    });
  }

  getProviderCooldown(slotOrProviderKey, now = Date.now()) {
    const entry = this.providerCooldowns.get(slotOrProviderKey);
    if (!entry) return null;
    if (entry.until && Date.parse(entry.until) <= now) {
      this.providerCooldowns.delete(slotOrProviderKey);
      return null;
    }
    return entry;
  }

  clearProviderCooldown(slotOrProviderKey) {
    this.providerCooldowns.delete(slotOrProviderKey);
  }

  getAllCooldowns(now = Date.now()) {
    const result = {};
    for (const [k, v] of this.providerCooldowns.entries()) {
      if (v.until && Date.parse(v.until) <= now) {
        this.providerCooldowns.delete(k);
        continue;
      }
      result[k] = {
        ...v,
        remainingSec: v.until ? Math.max(0, Math.ceil((Date.parse(v.until) - now) / 1000)) : 0,
      };
    }
    return result;
  }

  // ---- Run History ----

  async appendRun(runRecord) {
    this.runs.push(runRecord);
    if (this.runs.length > MAX_RUN_HISTORY) {
      this.runs = this.runs.slice(-MAX_RUN_HISTORY);
    }
    await this.saveRuns();
  }

  async clearRuns() {
    this.runs = [];
    await this.saveRuns();
  }

  getRuns() {
    return structuredClone(this.runs).reverse();
  }
}
