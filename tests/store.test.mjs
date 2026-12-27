import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { validateConfiguredCliPath } from '../src/server/cli-manager.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import { containsSecretFragment } from '../src/server/redactor.mjs';
import {
  computeKeyOutcomeCounts,
  countEligibleStageModels,
  getEffectiveBaseUrl,
  KEY_OUTCOME_WINDOW_MS,
  MAX_MAX_PARALLEL,
  MIN_MAX_PARALLEL,
  normalizeImplementMode,
  normalizeMaxParallel,
  normalizePlanMode,
  OFFICIAL_BASE_URLS,
  resolveOrchestratorYieldForMode,
  resolveSlotCooldownModelKey,
  SchedulerStore,
  VALID_IMPLEMENT_MODES,
  VALID_PLAN_MODES,
} from '../src/server/store.mjs';
import { validateTriggerPhrase } from '../src/server/triggers.mjs';

test('default config contains only Antigravity with empty defaultModel and supports dynamic templates + unique names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dyn-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Only Antigravity by default, defaultModel empty
    assert.deepEqual(Object.keys(store.config.providers), ['agy']);
    assert.equal(store.config.providers.agy.name, 'Antigravity');
    assert.equal(store.config.providers.agy.defaultModel, '');

    // Add OpenAI from template -> default wireApi is chat, baseUrl empty (resolves to official), defaultModel empty
    const openai = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    assert.equal(openai.id, 'openai');
    assert.equal(openai.wireApi, 'chat');
    assert.equal(openai.baseUrl, '');
    assert.equal(openai.defaultModel, '');
    assert.equal(getEffectiveBaseUrl(openai), OFFICIAL_BASE_URLS.openai);

    // Add Claude from template -> default wireApi is anthropic
    const claude = await store.addProvider({ templateId: 'claude', name: 'Claude' });
    assert.equal(claude.wireApi, 'anthropic');
    assert.equal(getEffectiveBaseUrl(claude), OFFICIAL_BASE_URLS.claude);

    // Duplicate name rejected (case-insensitive)
    await assert.rejects(() => store.addProvider({ templateId: 'openai', name: 'openai' }));
    await assert.rejects(() => store.updateProvider(claude.id, { name: 'OpenAI' }));

    // Setting exact official URL normalizes back to empty (gray default)
    await store.updateProvider(claude.id, { baseUrl: 'https://api.anthropic.com/' });
    assert.equal(store.config.providers[claude.id].baseUrl, '');

    // Custom URL override persists
    await store.updateProvider(openai.id, { baseUrl: 'https://example.gateway/v1' });
    assert.equal(getEffectiveBaseUrl(store.config.providers[openai.id]), 'https://example.gateway/v1');

    // Add completely custom provider
    const custom = await store.addProvider({
      templateId: 'custom',
      name: 'My Relay',
      baseUrl: 'https://relay.example.com/v1',
      wireApi: 'responses',
      cli: 'codex',
    });
    assert.equal(custom.name, 'My Relay');
    assert.equal(custom.wireApi, 'responses');
    assert.equal(custom.kind, 'payg');

    // Built-in agy cannot be deleted; custom provider can be deleted cleanly
    await assert.rejects(() => store.deleteProvider('agy'));
    await store.deleteProvider(custom.id);
    assert.equal(store.config.providers[custom.id], undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store separates config & secrets, never leaks plaintext keys, and enforces subscription compliance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.addProvider({ templateId: 'opencode', name: 'OpenCode Go' });

    // Antigravity must reject all API keys; OpenCode Go allows exactly 1 personal API key and rejects multi-key pooling
    await assert.rejects(() => store.addKey('agy', { label: 'bad', secret: 'sk-1234567890' }));
    await store.addKey('opencode', { label: 'Personal Go', secret: 'sk-opencode-single-1234' });
    assert.equal(store.getPublicKeys('opencode').length, 1);
    await assert.rejects(() => store.addKey('opencode', { label: 'Second', secret: 'sk-opencode-second-5678' }));
    await assert.rejects(() => store.bulkImportKeys('opencode', 'sk-opencode-bulk-9999'));

    // Add pay-as-you-go keys
    const r1 = await store.addKey('openai', { label: 'Primary', secret: 'sk-primary-11112222' });
    assert.equal(r1.wasFirst, true);
    await store.addKey('openai', { label: 'Backup', secret: 'sk-backup-33334444' });

    const pub = store.getPublicKeys('openai');
    assert.equal(pub.length, 2);
    assert.equal(pub[0].masked, 'sk-***2222');
    assert.equal(pub[0].secret, undefined);

    // Atomic drag-and-drop reorder preserves all secrets and updates order
    const reordered = await store.reorderKeys('openai', [pub[1].id, pub[0].id]);
    assert.equal(reordered[0].id, pub[1].id);
    assert.equal(reordered[1].id, pub[0].id);
    await store.reorderKeys('openai', [pub[0].id, pub[1].id]);

    // Ordered vs round-robin selection
    assert.equal(store.selectCandidateKeys('openai')[0].label, 'Primary');
    await store.updateProvider('openai', { rotationMode: 'round_robin' });
    const rr1 = store.selectCandidateKeys('openai')[0].label;
    const rr2 = store.selectCandidateKeys('openai')[0].label;
    assert.notEqual(rr1, rr2);

    // Export/import config must include pluginVersion, never include secrets, and preserve secrets.json
    const exported = store.exportSafeConfig('0.1.0');
    assert.equal(exported.format, 'model-scheduler-backup');
    assert.equal(exported.pluginVersion, '0.1.0');
    assert.ok(!JSON.stringify(exported).includes('sk-primary-11112222'));

    // Higher plugin version backup MUST be rejected on lower plugin version
    const higherVersionBackup = structuredClone(exported);
    higherVersionBackup.pluginVersion = '0.2.0';
    await assert.rejects(
      () => store.importSafeConfig(higherVersionBackup, { currentPluginVersion: '0.1.0' }),
      { message: '低版本插件无法导入高版本插件配置' },
    );

    // Invalid parameters / malformed payload MUST be rejected with exact message
    await assert.rejects(
      () => store.importSafeConfig({ format: 'wrong', pluginVersion: '0.1.0', config: {} }, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const badRange = structuredClone(exported);
    badRange.config.failover.agyReservePercent = 999;
    await assert.rejects(
      () => store.importSafeConfig(badRange, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const badRouting = structuredClone(exported);
    badRouting.config.routing.plan.push({ id: 'bad', providerId: 'nonexistent', model: '', label: 'x', enabled: true });
    await assert.rejects(
      () => store.importSafeConfig(badRouting, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );
    const leakedSecret = structuredClone(exported);
    leakedSecret.config.providers.openai.apiKey = 'sk-proj-1234567890abcdef';
    await assert.rejects(
      () => store.importSafeConfig(leakedSecret, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );

    // Exported backups omit machine-local language state; legacy bad values are still rejected
    assert.equal('uiLanguage' in exported.config, false);
    assert.equal('uiLanguageSource' in exported.config, false);
    assert.equal('lastClientLocale' in exported.config, false);
    const badLang = structuredClone(exported);
    badLang.config.uiLanguage = 'jp';
    await assert.rejects(
      () => store.importSafeConfig(badLang, { currentPluginVersion: '0.1.0' }),
      { message: '配置参数错误' },
    );

    // Valid same-version (or lower-version) backup imports cleanly without wiping secrets or overriding local client language
    await store.applyDetectedClientLanguage('ja-JP', { source: 'host' });
    exported.config.failover.agyReservePercent = 10;
    exported.config.uiLanguage = 'en';
    await store.importSafeConfig(exported, { currentPluginVersion: '0.1.0' });

    const store2 = new SchedulerStore(dir);
    await store2.init();
    assert.equal(store2.config.failover.agyReservePercent, 10);
    assert.equal(store2.config.uiLanguage, 'ja');
    assert.equal(store2.config.uiLanguageSource, 'auto');
    assert.equal(store2.config.lastClientLocale, 'ja-jp');
    assert.equal(store2.getPublicKeys('openai').length, 2);

    await store2.updateUiLanguage('ru');
    assert.equal(store2.config.uiLanguage, 'ru');
    await store2.updateUiLanguage('la');
    assert.equal(store2.config.uiLanguage, 'la');
    await store2.updateUiLanguage('zh');
    assert.equal(store2.config.uiLanguage, 'zh');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('triggerMode defaults to keywords, persists global, validates backups, and preserves trigger list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-trigger-mode-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.triggerMode, 'keywords');

    await store.addTrigger('自定义触发');
    const savedTriggers = structuredClone(store.config.triggers);

    const mode = await store.updateTriggerMode('global');
    assert.equal(mode, 'global');
    assert.equal(store.config.triggerMode, 'global');
    assert.deepEqual(store.config.triggers, savedTriggers);

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.equal(reloaded.config.triggerMode, 'global');
    assert.deepEqual(reloaded.config.triggers, savedTriggers);

    // Invalid mode rejection leaves current mode intact
    await assert.rejects(() => store.updateTriggerMode('bogus'), Error);
    await assert.rejects(() => store.updateTriggerMode(''), Error);
    await assert.rejects(() => store.updateTriggerMode(null), Error);
    assert.equal(store.config.triggerMode, 'global');

    // Backup round-trip preserves triggerMode and triggers
    const backup = store.exportSafeConfig('1.0.6');
    assert.equal(backup.config.triggerMode, 'global');
    assert.deepEqual(backup.config.triggers, savedTriggers);
    await store.updateTriggerMode('keywords');
    const imported = await store.importSafeConfig(backup, { currentPluginVersion: '1.0.6' });
    assert.equal(imported.triggerMode, 'global');
    assert.deepEqual(imported.triggers, savedTriggers);

    // Legacy backup without triggerMode remains valid and defaults to keywords
    const legacy = structuredClone(backup);
    delete legacy.config.triggerMode;
    const legacyImported = await store.importSafeConfig(legacy, { currentPluginVersion: '1.0.6' });
    assert.equal(legacyImported.triggerMode, 'keywords');
    assert.deepEqual(legacyImported.triggers, savedTriggers);

    // Invalid triggerMode in backup is rejected
    const badBackup = structuredClone(backup);
    badBackup.config.triggerMode = 'always';
    await assert.rejects(
      () => store.importSafeConfig(badBackup, { currentPluginVersion: '1.0.6' }),
      /配置参数错误/u,
    );

    // Malformed persisted triggerMode normalizes to keywords on reload
    const persisted = reloaded.getConfig();
    persisted.triggerMode = 'weird';
    await writeFile(join(dir, 'config.json'), JSON.stringify(persisted), 'utf8');
    const normalized = new SchedulerStore(dir);
    await normalized.init();
    assert.equal(normalized.config.triggerMode, 'keywords');
    assert.deepEqual(normalized.config.triggers, savedTriggers);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('orchestratorYield defaults independently per mode, persists toggles, validates backups, migrates legacy config, and normalizes malformed config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-orchestrator-yield-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.deepEqual(store.config.orchestratorYield, { keywords: true, global: true });
    assert.equal(Object.hasOwn(store.config, 'yieldToOrchestrator'), false);
    assert.equal(store.setYieldToOrchestrator, undefined);

    // resolveOrchestratorYieldForMode precedence and fallbacks
    assert.equal(resolveOrchestratorYieldForMode(store.config, 'keywords'), true);
    assert.equal(resolveOrchestratorYieldForMode(store.config, 'global'), true);
    assert.equal(resolveOrchestratorYieldForMode(undefined, 'global'), true);
    assert.equal(resolveOrchestratorYieldForMode({}, 'keywords'), true);
    assert.equal(
      resolveOrchestratorYieldForMode(
        { orchestratorYield: { keywords: false, global: true } },
        'keywords',
      ),
      false,
    );
    assert.equal(
      resolveOrchestratorYieldForMode(
        { orchestratorYield: { keywords: false, global: true } },
        'global',
      ),
      true,
    );
    assert.equal(
      resolveOrchestratorYieldForMode(
        { orchestratorYield: { keywords: false, global: true } },
        'bogus',
      ),
      false,
    );
    assert.equal(resolveOrchestratorYieldForMode({ yieldToOrchestrator: false }, 'keywords'), false);
    assert.equal(resolveOrchestratorYieldForMode({ yieldToOrchestrator: false }, 'global'), false);
    assert.equal(
      resolveOrchestratorYieldForMode(
        { yieldToOrchestrator: false, orchestratorYield: { keywords: true } },
        'keywords',
      ),
      true,
    );
    assert.equal(
      resolveOrchestratorYieldForMode(
        { yieldToOrchestrator: false, orchestratorYield: { keywords: true } },
        'global',
      ),
      false,
    );
    assert.equal(
      resolveOrchestratorYieldForMode(
        { yieldToOrchestrator: true, orchestratorYield: { keywords: 'weird', global: false } },
        'keywords',
      ),
      true,
    );

    // Independent toggles persist across reload
    assert.deepEqual(await store.setOrchestratorYield('keywords', false), {
      keywords: false,
      global: true,
    });
    assert.deepEqual(store.config.orchestratorYield, { keywords: false, global: true });
    assert.equal(Object.hasOwn(store.config, 'yieldToOrchestrator'), false);
    let reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.config.orchestratorYield, { keywords: false, global: true });

    assert.deepEqual(await reloaded.setOrchestratorYield('global', false), {
      keywords: false,
      global: false,
    });
    reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.config.orchestratorYield, { keywords: false, global: false });

    assert.deepEqual(await reloaded.setOrchestratorYield('keywords', true), {
      keywords: true,
      global: false,
    });
    reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.config.orchestratorYield, { keywords: true, global: false });

    // updateRouting preservation never reintroduces legacy yieldToOrchestrator
    await reloaded.updateRouting({ planMode: 'parallel', maxParallel: 3 });
    assert.deepEqual(reloaded.config.orchestratorYield, { keywords: true, global: false });
    assert.equal(Object.hasOwn(reloaded.config, 'yieldToOrchestrator'), false);

    // Invalid mode / enabled rejection with exact message and no mutation
    for (const badMode of ['bogus', '', null, undefined, 1, {}]) {
      await assert.rejects(
        () => reloaded.setOrchestratorYield(badMode, true),
        { message: '配置参数错误' },
        `mode=${JSON.stringify(badMode)}`,
      );
    }
    for (const badEnabled of ['false', 0, 1, null, undefined, {}]) {
      await assert.rejects(
        () => reloaded.setOrchestratorYield('keywords', badEnabled),
        { message: '配置参数错误' },
        `enabled=${JSON.stringify(badEnabled)}`,
      );
    }
    assert.deepEqual(reloaded.config.orchestratorYield, { keywords: true, global: false });

    // Backup round-trip preserves per-mode orchestratorYield and drops legacy key
    const backup = reloaded.exportSafeConfig('1.2.1');
    assert.deepEqual(backup.config.orchestratorYield, { keywords: true, global: false });
    assert.equal(Object.hasOwn(backup.config, 'yieldToOrchestrator'), false);
    await reloaded.setOrchestratorYield('keywords', false);
    await reloaded.setOrchestratorYield('global', true);
    const imported = await reloaded.importSafeConfig(backup, { currentPluginVersion: '1.2.1' });
    assert.deepEqual(imported.orchestratorYield, { keywords: true, global: false });
    assert.equal(Object.hasOwn(imported, 'yieldToOrchestrator'), false);

    // Legacy backup with yieldToOrchestrator: false migrates both modes to false
    const legacyBackup = structuredClone(backup);
    delete legacyBackup.config.orchestratorYield;
    legacyBackup.config.yieldToOrchestrator = false;
    const legacyImported = await reloaded.importSafeConfig(legacyBackup, {
      currentPluginVersion: '1.2.1',
    });
    assert.deepEqual(legacyImported.orchestratorYield, { keywords: false, global: false });
    assert.equal(Object.hasOwn(legacyImported, 'yieldToOrchestrator'), false);

    // Backup omitting both fields remains valid and defaults to true per mode
    const omittedBackup = structuredClone(backup);
    delete omittedBackup.config.orchestratorYield;
    delete omittedBackup.config.yieldToOrchestrator;
    const omittedImported = await reloaded.importSafeConfig(omittedBackup, {
      currentPluginVersion: '1.2.1',
    });
    assert.deepEqual(omittedImported.orchestratorYield, { keywords: true, global: true });

    // Partial orchestratorYield objects default omitted fields to true
    const partialKeywords = structuredClone(backup);
    partialKeywords.config.orchestratorYield = { keywords: false };
    assert.deepEqual(
      (await reloaded.importSafeConfig(partialKeywords, { currentPluginVersion: '1.2.1' }))
        .orchestratorYield,
      { keywords: false, global: true },
    );
    const partialGlobal = structuredClone(backup);
    partialGlobal.config.orchestratorYield = { global: false };
    assert.deepEqual(
      (await reloaded.importSafeConfig(partialGlobal, { currentPluginVersion: '1.2.1' }))
        .orchestratorYield,
      { keywords: true, global: false },
    );
    const emptyYield = structuredClone(backup);
    emptyYield.config.orchestratorYield = {};
    assert.deepEqual(
      (await reloaded.importSafeConfig(emptyYield, { currentPluginVersion: '1.2.1' }))
        .orchestratorYield,
      { keywords: true, global: true },
    );

    // Invalid orchestratorYield and legacy yieldToOrchestrator payloads rejected
    for (const badYield of [null, 'bad', true, 123, []]) {
      const badBackup = structuredClone(backup);
      badBackup.config.orchestratorYield = badYield;
      await assert.rejects(
        () => reloaded.importSafeConfig(badBackup, { currentPluginVersion: '1.2.1' }),
        { message: '配置参数错误' },
        `orchestratorYield=${JSON.stringify(badYield)}`,
      );
    }
    for (const [key, value] of [
      ['keywords', 'false'],
      ['keywords', 0],
      ['keywords', null],
      ['global', 1],
      ['global', 'true'],
      ['global', null],
    ]) {
      const badBackup = structuredClone(backup);
      badBackup.config.orchestratorYield = { [key]: value };
      await assert.rejects(
        () => reloaded.importSafeConfig(badBackup, { currentPluginVersion: '1.2.1' }),
        { message: '配置参数错误' },
        `${key}=${JSON.stringify(value)}`,
      );
    }
    const badLegacy = structuredClone(backup);
    badLegacy.config.yieldToOrchestrator = 'false';
    await assert.rejects(
      () => reloaded.importSafeConfig(badLegacy, { currentPluginVersion: '1.2.1' }),
      { message: '配置参数错误' },
    );

    // Malformed persisted orchestratorYield normalizes valid keys and defaults invalid ones
    const persisted = reloaded.getConfig();
    persisted.orchestratorYield = { keywords: 'weird', global: false };
    await writeFile(join(dir, 'config.json'), JSON.stringify(persisted), 'utf8');
    let normalized = new SchedulerStore(dir);
    await normalized.init();
    assert.deepEqual(normalized.config.orchestratorYield, { keywords: true, global: false });
    assert.equal(Object.hasOwn(normalized.config, 'yieldToOrchestrator'), false);

    const persistedMalformed = reloaded.getConfig();
    persistedMalformed.orchestratorYield = 'weird';
    persistedMalformed.yieldToOrchestrator = 'weird';
    await writeFile(join(dir, 'config.json'), JSON.stringify(persistedMalformed), 'utf8');
    normalized = new SchedulerStore(dir);
    await normalized.init();
    assert.deepEqual(normalized.config.orchestratorYield, { keywords: true, global: true });
    assert.equal(Object.hasOwn(normalized.config, 'yieldToOrchestrator'), false);

    // Malformed persisted legacy yieldToOrchestrator also normalizes to true/true
    const persistedLegacyMalformed = reloaded.getConfig();
    delete persistedLegacyMalformed.orchestratorYield;
    persistedLegacyMalformed.yieldToOrchestrator = 'weird';
    await writeFile(join(dir, 'config.json'), JSON.stringify(persistedLegacyMalformed), 'utf8');
    normalized = new SchedulerStore(dir);
    await normalized.init();
    assert.deepEqual(normalized.config.orchestratorYield, { keywords: true, global: true });
    assert.equal(Object.hasOwn(normalized.config, 'yieldToOrchestrator'), false);

    // Persisted legacy yieldToOrchestrator: false migrates both modes to false
    const persistedLegacy = reloaded.getConfig();
    delete persistedLegacy.orchestratorYield;
    persistedLegacy.yieldToOrchestrator = false;
    await writeFile(join(dir, 'config.json'), JSON.stringify(persistedLegacy), 'utf8');
    normalized = new SchedulerStore(dir);
    await normalized.init();
    assert.deepEqual(normalized.config.orchestratorYield, { keywords: false, global: false });
    assert.equal(Object.hasOwn(normalized.config, 'yieldToOrchestrator'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_withCrossProcessLock uses token ownership so stale-evicted lock never unlinks a new owner lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-lock-token-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const foreignToken = '999999:123456:foreign-owner-uuid\n';

    await store._withCrossProcessLock(async () => {
      // Simulate another process evicting our lock and acquiring it with a new token
      await writeFile(store.lockPath, foreignToken, 'utf8');
    });

    // Foreign owner's lock file MUST remain intact
    const remaining = await readFile(store.lockPath, 'utf8');
    assert.equal(remaining, foreignToken);

    // Normal acquisition + release cleans up its own token lock file
    await rm(store.lockPath, { force: true });
    await store._withCrossProcessLock(async () => {
      const held = await readFile(store.lockPath, 'utf8');
      assert.match(held.trim(), /^\d+:\d+:[0-9a-f-]+$/u);
    });
    await assert.rejects(() => readFile(store.lockPath, 'utf8'), { code: 'ENOENT' });

    // Stale lock eviction works properly
    await writeFile(store.lockPath, '1:1:old-stale\n', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(store.lockPath, oldTime, oldTime);
    let ran = false;
    await store._withCrossProcessLock(async () => {
      ran = true;
    }, { staleMs: 500 });
    assert.equal(ran, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('recordKeyOutcome preserves in-memory roundRobinCursor across external secrets.json reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-rr-cursor-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.updateProvider('openai', { rotationMode: 'round_robin' });
    await store.addKey('openai', { label: 'K1', secret: 'sk-rr-1111111111' });
    await store.addKey('openai', { label: 'K2', secret: 'sk-rr-2222222222' });
    await store.addKey('openai', { label: 'K3', secret: 'sk-rr-3333333333' });

    const firstPick = store.selectCandidateKeys('openai')[0];
    assert.equal(firstPick.label, 'K1');
    const cursorBefore = store.secrets.roundRobinCursor.openai;
    assert.equal(cursorBefore, 1);

    // Simulate external process rewriting secrets.json with an older/missing cursor
    const onDisk = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    onDisk.roundRobinCursor = {};
    onDisk.updatedAt = new Date(Date.now() + 1000).toISOString();
    await writeFile(store.secretsPath, JSON.stringify(onDisk, null, 2) + ' ', 'utf8');

    await store.recordKeyOutcome('openai', firstPick.id, { ok: true, latencyMs: 42 });
    assert.equal(store.secrets.roundRobinCursor.openai, cursorBefore);
    const savedOnDisk = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    assert.equal(savedOnDisk.roundRobinCursor.openai, cursorBefore);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('agyAllowCreditOverages and agyExecMode defaults, persistence, backup round-trip, legacy omission, and validation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-agy-opts-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.providers.agy.agyAllowCreditOverages, false);
    assert.equal(store.config.providers.agy.agyExecMode, 'auto');

    // Invalid updates rejected with exact message
    await assert.rejects(
      () => store.updateProvider('agy', { agyAllowCreditOverages: 'yes' }),
      { message: '配置参数错误' },
    );
    await assert.rejects(
      () => store.updateProvider('agy', { agyExecMode: 'unsafe' }),
      { message: '配置参数错误' },
    );

    // Valid update persists across reload
    await store.updateProvider('agy', { agyAllowCreditOverages: true, agyExecMode: 'accept-edits' });
    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.equal(reloaded.config.providers.agy.agyAllowCreditOverages, true);
    assert.equal(reloaded.config.providers.agy.agyExecMode, 'accept-edits');

    // Backup round-trip
    const backup = reloaded.exportSafeConfig('1.1.7');
    assert.equal(backup.config.providers.agy.agyAllowCreditOverages, true);
    assert.equal(backup.config.providers.agy.agyExecMode, 'accept-edits');

    await store.updateProvider('agy', { agyAllowCreditOverages: false, agyExecMode: 'auto' });
    const imported = await store.importSafeConfig(backup, { currentPluginVersion: '1.1.7' });
    assert.equal(imported.providers.agy.agyAllowCreditOverages, true);
    assert.equal(imported.providers.agy.agyExecMode, 'accept-edits');

    // Legacy backup omitting both fields remains valid and normalizes to false / 'auto'
    const legacy = structuredClone(backup);
    delete legacy.config.providers.agy.agyAllowCreditOverages;
    delete legacy.config.providers.agy.agyExecMode;
    const legacyImported = await store.importSafeConfig(legacy, { currentPluginVersion: '1.1.7' });
    assert.equal(legacyImported.providers.agy.agyAllowCreditOverages, false);
    assert.equal(legacyImported.providers.agy.agyExecMode, 'auto');

    // Invalid values in backup rejected with exact message
    const badBool = structuredClone(backup);
    badBool.config.providers.agy.agyAllowCreditOverages = 1;
    await assert.rejects(
      () => store.importSafeConfig(badBool, { currentPluginVersion: '1.1.7' }),
      { message: '配置参数错误' },
    );

    const badMode = structuredClone(backup);
    badMode.config.providers.agy.agyExecMode = 'yolo';
    await assert.rejects(
      () => store.importSafeConfig(badMode, { currentPluginVersion: '1.1.7' }),
      { message: '配置参数错误' },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('routing planMode/implementMode/maxParallel/concurrency defaults, partial updates, validation, and backup round-trip/legacy compatibility', async () => {
  assert.deepEqual([...VALID_PLAN_MODES], ['serial', 'parallel', 'race', 'ensemble']);
  assert.deepEqual([...VALID_IMPLEMENT_MODES], ['serial', 'parallel']);
  assert.equal(MIN_MAX_PARALLEL, 2);
  assert.equal(MAX_MAX_PARALLEL, 4);
  assert.equal(normalizePlanMode('parallel'), 'parallel');
  assert.equal(normalizePlanMode('bogus'), 'serial');
  assert.equal(normalizeImplementMode('parallel'), 'parallel');
  assert.equal(normalizeImplementMode('race'), 'serial');
  assert.equal(normalizeMaxParallel(3), 3);
  assert.equal(normalizeMaxParallel(4), 4);
  assert.equal(normalizeMaxParallel(1), 2);
  assert.equal(normalizeMaxParallel(9), 4);
  assert.equal(normalizeMaxParallel(undefined), 2);

  const dir = await mkdtemp(join(tmpdir(), 'ms-routing-modes-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.routing.planMode, 'serial');
    assert.equal(store.config.routing.implementMode, 'serial');
    assert.equal(store.config.routing.maxParallel, 2);
    assert.equal(store.config.routing.planConcurrency, 2);
    assert.equal(store.config.routing.implementConcurrency, 2);

    const initialPlan = structuredClone(store.config.routing.plan);
    const initialImplement = structuredClone(store.config.routing.implement);

    // Partial update changes only requested fields and preserves plan/implement arrays;
    // maxParallel-only updates sync both stage concurrencies to maxParallel.
    const updated = await store.updateRouting({ planMode: 'parallel', maxParallel: 3 });
    assert.equal(updated.routing.planMode, 'parallel');
    assert.equal(updated.routing.implementMode, 'serial');
    assert.equal(updated.routing.maxParallel, 3);
    assert.equal(updated.routing.planConcurrency, 3);
    assert.equal(updated.routing.implementConcurrency, 3);
    assert.deepEqual(updated.routing.plan, initialPlan);
    assert.deepEqual(updated.routing.implement, initialImplement);

    // Independent stage concurrency updates preserve the omitted stage field and keep maxParallel valid.
    const planStageUpdated = await store.updateRouting({ planConcurrency: 4 });
    assert.equal(planStageUpdated.routing.maxParallel, 3);
    assert.equal(planStageUpdated.routing.planConcurrency, 4);
    assert.equal(planStageUpdated.routing.implementConcurrency, 3);

    const implStageUpdated = await store.updateRouting({ implementConcurrency: 2 });
    assert.equal(implStageUpdated.routing.maxParallel, 3);
    assert.equal(implStageUpdated.routing.planConcurrency, 4);
    assert.equal(implStageUpdated.routing.implementConcurrency, 2);

    await store.updateRouting({ implementMode: 'parallel', planMode: 'ensemble', maxParallel: 2 });
    assert.equal(store.config.routing.planMode, 'ensemble');
    assert.equal(store.config.routing.implementMode, 'parallel');
    assert.equal(store.config.routing.maxParallel, 2);
    assert.equal(store.config.routing.planConcurrency, 2);
    assert.equal(store.config.routing.implementConcurrency, 2);

    // maxParallel=4 is now valid and syncs both stage concurrencies when they are omitted.
    await store.updateRouting({ maxParallel: 4 });
    assert.equal(store.config.routing.maxParallel, 4);
    assert.equal(store.config.routing.planConcurrency, 4);
    assert.equal(store.config.routing.implementConcurrency, 4);
    await store.updateRouting({ maxParallel: 2 });

    // Invalid updates reject with exact message and leave current config untouched
    for (const bad of [
      { planMode: 'bogus' },
      { planMode: null },
      { planMode: 1 },
      { implementMode: 'race' },
      { implementMode: 'ensemble' },
      { implementMode: null },
      { maxParallel: 1 },
      { maxParallel: 5 },
      { maxParallel: 2.5 },
      { maxParallel: '2' },
      { maxParallel: null },
      { planConcurrency: 1 },
      { planConcurrency: 5 },
      { planConcurrency: 2.5 },
      { planConcurrency: '2' },
      { planConcurrency: null },
      { implementConcurrency: 1 },
      { implementConcurrency: 5 },
      { implementConcurrency: 2.5 },
      { implementConcurrency: '2' },
      { implementConcurrency: null },
    ]) {
      await assert.rejects(() => store.updateRouting(bad), { message: '配置参数错误' }, JSON.stringify(bad));
    }
    assert.equal(store.config.routing.planMode, 'ensemble');
    assert.equal(store.config.routing.implementMode, 'parallel');
    assert.equal(store.config.routing.maxParallel, 2);
    assert.equal(store.config.routing.planConcurrency, 2);
    assert.equal(store.config.routing.implementConcurrency, 2);

    // Persistence across reload
    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.equal(reloaded.config.routing.planMode, 'ensemble');
    assert.equal(reloaded.config.routing.implementMode, 'parallel');
    assert.equal(reloaded.config.routing.maxParallel, 2);
    assert.equal(reloaded.config.routing.planConcurrency, 2);
    assert.equal(reloaded.config.routing.implementConcurrency, 2);

    await reloaded.updateRouting({ planConcurrency: 4, implementConcurrency: 3 });

    // Backup round-trip preserves all 5 fields
    const backup = reloaded.exportSafeConfig('1.2.1');
    assert.equal(backup.config.routing.planMode, 'ensemble');
    assert.equal(backup.config.routing.implementMode, 'parallel');
    assert.equal(backup.config.routing.maxParallel, 2);
    assert.equal(backup.config.routing.planConcurrency, 4);
    assert.equal(backup.config.routing.implementConcurrency, 3);

    await store.updateRouting({
      planMode: 'serial',
      implementMode: 'serial',
      maxParallel: 2,
      planConcurrency: 2,
      implementConcurrency: 2,
    });
    const imported = await store.importSafeConfig(backup, { currentPluginVersion: '1.2.1' });
    assert.equal(imported.routing.planMode, 'ensemble');
    assert.equal(imported.routing.implementMode, 'parallel');
    assert.equal(imported.routing.maxParallel, 2);
    assert.equal(imported.routing.planConcurrency, 4);
    assert.equal(imported.routing.implementConcurrency, 3);

    // Legacy backup omitting all fields remains valid and normalizes to defaults
    const legacy = structuredClone(backup);
    delete legacy.config.routing.planMode;
    delete legacy.config.routing.implementMode;
    delete legacy.config.routing.maxParallel;
    delete legacy.config.routing.planConcurrency;
    delete legacy.config.routing.implementConcurrency;
    const legacyImported = await store.importSafeConfig(legacy, { currentPluginVersion: '1.2.1' });
    assert.equal(legacyImported.routing.planMode, 'serial');
    assert.equal(legacyImported.routing.implementMode, 'serial');
    assert.equal(legacyImported.routing.maxParallel, 2);
    assert.equal(legacyImported.routing.planConcurrency, 2);
    assert.equal(legacyImported.routing.implementConcurrency, 2);

    // Legacy backup with only maxParallel defaults missing stage concurrencies to it
    const legacyMaxOnly = structuredClone(backup);
    delete legacyMaxOnly.config.routing.planConcurrency;
    delete legacyMaxOnly.config.routing.implementConcurrency;
    legacyMaxOnly.config.routing.maxParallel = 3;
    const legacyMaxImported = await store.importSafeConfig(legacyMaxOnly, { currentPluginVersion: '1.2.1' });
    assert.equal(legacyMaxImported.routing.maxParallel, 3);
    assert.equal(legacyMaxImported.routing.planConcurrency, 3);
    assert.equal(legacyMaxImported.routing.implementConcurrency, 3);

    // Strict backup validation accepts maxParallel=4 and rejects invalid defined values
    const validFour = structuredClone(backup);
    validFour.config.routing.maxParallel = 4;
    validFour.config.routing.planConcurrency = 4;
    validFour.config.routing.implementConcurrency = 4;
    const importedFour = await store.importSafeConfig(validFour, { currentPluginVersion: '1.2.1' });
    assert.equal(importedFour.routing.maxParallel, 4);
    assert.equal(importedFour.routing.planConcurrency, 4);
    assert.equal(importedFour.routing.implementConcurrency, 4);

    for (const [field, value] of [
      ['planMode', 'bogus'],
      ['planMode', 123],
      ['implementMode', 'race'],
      ['implementMode', false],
      ['maxParallel', 1],
      ['maxParallel', 5],
      ['maxParallel', 2.5],
      ['maxParallel', '3'],
      ['maxParallel', null],
      ['planConcurrency', 1],
      ['planConcurrency', 5],
      ['planConcurrency', 2.5],
      ['planConcurrency', '3'],
      ['planConcurrency', null],
      ['implementConcurrency', 1],
      ['implementConcurrency', 5],
      ['implementConcurrency', 2.5],
      ['implementConcurrency', '3'],
      ['implementConcurrency', null],
    ]) {
      const badBackup = structuredClone(backup);
      badBackup.config.routing[field] = value;
      await assert.rejects(
        () => store.importSafeConfig(badBackup, { currentPluginVersion: '1.2.1' }),
        { message: '配置参数错误' },
        `${field}=${JSON.stringify(value)}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('countEligibleStageModels enforces enabled providers, per-provider caps, and race/ensemble pair dedupe', () => {
  assert.equal(countEligibleStageModels(null, {}), 0);
  assert.equal(countEligibleStageModels([], null), 0);
  assert.equal(countEligibleStageModels('bad', {}), 0);
  assert.equal(countEligibleStageModels([], {}), 0);

  const providers = {
    agy: { id: 'agy', kind: 'subscription', enabled: true, defaultModel: 'sub-default' },
    payg: { id: 'payg', kind: 'payg', enabled: true, defaultModel: 'payg-default' },
    off: { id: 'off', kind: 'payg', enabled: false, defaultModel: '' },
  };

  // Subscription cap is strictly 1 even across distinct models.
  const subSlots = [
    { providerId: 'agy', model: 'm1' },
    { providerId: 'agy', model: 'm2', enabled: true },
    { providerId: 'agy', model: '' },
  ];
  assert.equal(countEligibleStageModels(subSlots, providers), 1);
  assert.equal(countEligibleStageModels(subSlots, providers, { mode: 'race' }), 1);
  assert.equal(countEligibleStageModels(subSlots, providers, { mode: 'ensemble' }), 1);

  // Duplicate PAYG model pairs count twice in parallel but once in race/ensemble.
  const dupSlots = [
    { providerId: 'payg', model: ' GPT-4 ', enabled: true },
    { providerId: 'payg', model: 'gpt-4', enabled: true },
    { providerId: 'payg', model: '', enabled: true },
    { providerId: 'payg', model: 'PAYG-DEFAULT', enabled: true },
  ];
  assert.equal(countEligibleStageModels(dupSlots, providers, { mode: 'parallel' }), 2);
  assert.equal(countEligibleStageModels(dupSlots, providers, { mode: 'race' }), 2);
  assert.equal(countEligibleStageModels(dupSlots, providers, { mode: 'ensemble' }), 2);

  const onlyDupSlots = [
    { providerId: 'payg', model: 'same', enabled: true },
    { providerId: 'payg', model: ' SAME ', enabled: true },
  ];
  assert.equal(countEligibleStageModels(onlyDupSlots, providers), 2);
  assert.equal(countEligibleStageModels(onlyDupSlots, providers, { mode: 'race' }), 1);
  assert.equal(countEligibleStageModels(onlyDupSlots, providers, { mode: 'ensemble' }), 1);

  // Default model fallback participates in pair dedupe, and PAYG cap is 2 across distinct models.
  const defaultPairSlots = [
    { providerId: 'payg', model: '' },
    { providerId: 'payg', model: 'PAYG-DEFAULT' },
    { providerId: 'payg', model: 'other' },
  ];
  assert.equal(countEligibleStageModels(defaultPairSlots, providers, { mode: 'race' }), 2);
  assert.equal(countEligibleStageModels(defaultPairSlots, providers, { mode: 'parallel' }), 2);

  // Disabled slots/providers, missing providers, forbidden keys, and malformed entries are ignored.
  const edgeSlots = [
    { providerId: 'payg', model: 'm1' },
    { providerId: 'payg', model: 'm2', enabled: false },
    { providerId: 'off', model: 'm1', enabled: true },
    { providerId: 'missing', model: 'm1', enabled: true },
    { providerId: '__proto__', model: 'm1', enabled: true },
    { providerId: 'constructor', model: 'm1', enabled: true },
    { providerId: 'toString', model: 'm1', enabled: true },
    null,
    { providerId: 42, model: 'm1', enabled: true },
  ];
  assert.equal(countEligibleStageModels(edgeSlots, providers), 1);
  assert.equal(countEligibleStageModels(edgeSlots, providers, { mode: 'race' }), 1);
});

test('clearRuns on store A prevents appendRun on store B from resurrecting cleared runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-runs-cross-process-'));
  try {
    const storeA = new SchedulerStore(dir);
    await storeA.init();
    await storeA.appendRun({
      id: 'run-old',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      providerId: 'agy',
    });

    const storeB = new SchedulerStore(dir);
    await storeB.init();
    assert.deepEqual(storeB.getRuns().map((r) => r.id), ['run-old']);

    await storeA.clearRuns();
    assert.deepEqual(storeA.getRuns(), []);
    assert.deepEqual(JSON.parse(await readFile(storeA.runsPath, 'utf8')), []);
    assert.ok(storeA._runsFp);
    assert.ok(storeA.syncMeta.runs?.updatedAt);
    // Store B still has stale in-memory run history
    assert.deepEqual(storeB.getRuns().map((r) => r.id), ['run-old']);

    await storeB.appendRun({
      id: 'run-new',
      startedAt: '2026-01-02T00:00:00.000Z',
      completedAt: '2026-01-02T00:00:01.000Z',
      providerId: 'agy',
    });

    assert.deepEqual(storeB.getRuns().map((r) => r.id), ['run-new']);
    assert.deepEqual(JSON.parse(await readFile(storeB.runsPath, 'utf8')).map((r) => r.id), ['run-new']);

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.getRuns().map((r) => r.id), ['run-new']);

    // Timestamp deduplication and chronological sort/MAX_RUN_HISTORY slicing remain intact
    await storeB.appendRun({
      id: 'run-new',
      startedAt: '2026-01-02T00:00:00.000Z',
      completedAt: '2026-01-02T00:00:05.000Z',
      providerId: 'agy',
    });
    const afterDedupe = JSON.parse(await readFile(storeB.runsPath, 'utf8'));
    assert.equal(afterDedupe.length, 1);
    assert.equal(afterDedupe[0].completedAt, '2026-01-02T00:00:05.000Z');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('queued clearRuns/appendRun ordering is preserved through the store write queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-runs-queue-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.appendRun({ id: 'run-1', startedAt: '2026-01-01T00:00:00.000Z' });

    const clearP = store.clearRuns();
    const appendP = store.appendRun({ id: 'run-2', startedAt: '2026-01-02T00:00:00.000Z' });
    await Promise.all([clearP, appendP]);
    assert.deepEqual(store.getRuns().map((r) => r.id), ['run-2']);
    assert.deepEqual(JSON.parse(await readFile(store.runsPath, 'utf8')).map((r) => r.id), ['run-2']);

    const appendP2 = store.appendRun({ id: 'run-3', startedAt: '2026-01-03T00:00:00.000Z' });
    const clearP2 = store.clearRuns();
    await Promise.all([appendP2, clearP2]);
    assert.deepEqual(store.getRuns(), []);
    assert.deepEqual(JSON.parse(await readFile(store.runsPath, 'utf8')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selectCandidateKeys supports 2-arg peek overload and advances cursor only when requested', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-key-cursor-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({
      name: 'Cursor Pool',
      baseUrl: 'https://api.example.com/v1',
    });
    await store.updateProvider(provider.id, { rotationMode: 'round_robin' });
    await store.addKey(provider.id, { label: 'k1', secret: 'sk-aaaaaaaa11111111' });
    await store.addKey(provider.id, { label: 'k2', secret: 'sk-bbbbbbbb22222222' });
    await store.addKey(provider.id, { label: 'k3', secret: 'sk-cccccccc33333333' });
    const pid = provider.id;
    const peekLabels = () =>
      store.selectCandidateKeys(pid, { advanceCursor: false }).map((k) => k.label);

    // Peek does not mutate cursor
    assert.deepEqual(peekLabels(), ['k1', 'k2', 'k3']);
    assert.equal(store.secrets.roundRobinCursor[pid] || 0, 0);

    // Legacy numeric/default signature advances cursor
    assert.deepEqual(
      store.selectCandidateKeys(pid).map((k) => k.label),
      ['k1', 'k2', 'k3'],
    );
    assert.equal(store.secrets.roundRobinCursor[pid], 1);

    // 2-arg object overload defaults to advanceCursor=false (peek)
    assert.deepEqual(peekLabels(), ['k2', 'k3', 'k1']);
    assert.deepEqual(
      store.selectCandidateKeys(pid, {}).map((k) => k.label),
      ['k2', 'k3', 'k1'],
    );
    assert.equal(store.secrets.roundRobinCursor[pid], 1);

    // Explicit advance through both signatures
    assert.deepEqual(
      store.selectCandidateKeys(pid, { advanceCursor: true }).map((k) => k.label),
      ['k2', 'k3', 'k1'],
    );
    assert.equal(store.secrets.roundRobinCursor[pid], 2);
    assert.deepEqual(
      store.selectCandidateKeys(pid, Date.now(), { advanceCursor: false }).map((k) => k.label),
      ['k3', 'k1', 'k2'],
    );
    assert.equal(store.secrets.roundRobinCursor[pid], 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('addProvider reserves subscriptions pool IDs while keeping existing providers intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-reserved-provider-id-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const first = await store.addProvider({ name: 'Subscriptions', baseUrl: 'https://api.example.com/v1' });
    assert.equal(first.id, 'subscriptions-2');
    assert.equal(Object.hasOwn(store.config.providers, 'subscriptions'), false);
    assert.ok(Object.hasOwn(store.config.providers, 'subscriptions-2'));

    const second = await store.addProvider({ name: 'Subscriptions!', baseUrl: 'https://api.example.com/v1' });
    assert.equal(second.id, 'subscriptions-3');

    const third = await store.addProvider({ name: '__subscriptions__', baseUrl: 'https://api.example.com/v1' });
    assert.equal(third.id, 'subscriptions-4');
    assert.equal(Object.hasOwn(store.config.providers, 'agy'), true);

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.ok(Object.hasOwn(reloaded.config.providers, 'subscriptions-2'));
    assert.ok(Object.hasOwn(reloaded.config.providers, 'subscriptions-3'));
    assert.ok(Object.hasOwn(reloaded.config.providers, 'subscriptions-4'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('countEligibleStageModels preferCliOnly filters runner=http slots before caps and pair dedupe', () => {
  const providers = {
    agy: { id: 'agy', kind: 'subscription', enabled: true, defaultModel: '' },
    payg: { id: 'payg', kind: 'payg', enabled: true, defaultModel: 'gpt-default' },
  };
  const slots = [
    { providerId: 'payg', model: 'm1', runner: 'http' },
    { providerId: 'payg', model: 'm2', runner: 'http' },
    { providerId: 'payg', model: 'm1', runner: 'auto' },
    { providerId: 'agy', model: 'sub1', runner: 'http' },
    { providerId: 'agy', model: 'sub2', runner: 'auto' },
  ];

  // Default behavior preserves all existing counts (HTTP slots included).
  assert.equal(countEligibleStageModels(slots, providers), 3);
  assert.equal(countEligibleStageModels(slots, providers, { mode: 'race' }), 3);

  // preferCliOnly removes explicit HTTP slots before provider caps/pair dedupe.
  assert.equal(countEligibleStageModels(slots, providers, { preferCliOnly: true }), 2);
  assert.equal(countEligibleStageModels(slots, providers, { mode: 'race', preferCliOnly: true }), 2);

  assert.equal(
    countEligibleStageModels([{ providerId: 'payg', model: 'x', runner: 'http' }], providers, {
      preferCliOnly: true,
    }),
    0,
  );
  assert.equal(
    countEligibleStageModels(
      [
        { providerId: 'payg', model: 'same', runner: 'http' },
        { providerId: 'payg', model: 'same', runner: 'auto' },
      ],
      providers,
      { mode: 'race', preferCliOnly: true },
    ),
    1,
  );
});

test('countEligibleStageModels skips model-less explicit http/codex slots while keeping auto slots and default-model fallbacks', () => {
  const providers = {
    agy: { id: 'agy', kind: 'subscription', enabled: true, defaultModel: 'sub-default' },
    payg: { id: 'payg', kind: 'payg', enabled: true, defaultModel: '' },
    withDefault: { id: 'withDefault', kind: 'payg', enabled: true, defaultModel: 'default-model' },
  };

  assert.equal(
    countEligibleStageModels(
      [
        { providerId: 'agy', model: '   ', runner: 'http' },
        { providerId: 'agy', model: '   ', runner: 'codex' },
        { providerId: 'payg', model: '', runner: 'http' },
        { providerId: 'payg', model: '   ', runner: 'codex' },
        { providerId: 'payg', model: 'm1', runner: 'http' },
        { providerId: 'payg', model: 'm2', runner: 'codex' },
      ],
      providers,
    ),
    2,
  );

  assert.equal(
    countEligibleStageModels(
      [
        { providerId: 'payg', model: '', runner: 'auto' },
        { providerId: 'withDefault', model: '', runner: 'codex' },
        { providerId: 'payg', model: '', runner: '' },
      ],
      providers,
      { mode: 'parallel' },
    ),
    3,
  );

  // Model-less http/codex slots must not consume provider caps or pair dedupe slots.
  assert.equal(
    countEligibleStageModels(
      [
        { providerId: 'payg', model: '', runner: 'http' },
        { providerId: 'payg', model: '', runner: 'codex' },
        { providerId: 'payg', model: 'same', runner: 'auto' },
      ],
      providers,
      { mode: 'race' },
    ),
    1,
  );
});

test('_validateBackupPayload rejects string "false" enabled flags on providers and routing slots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-backup-enabled-bool-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    const backup = store.exportSafeConfig('1.2.1');

    const badProvider = structuredClone(backup);
    badProvider.config.providers.openai.enabled = 'false';
    await assert.rejects(
      () => store.importSafeConfig(badProvider, { currentPluginVersion: '1.2.1' }),
      { message: '配置参数错误' },
    );

    const badSlot = structuredClone(backup);
    badSlot.config.routing.plan[0].enabled = 'false';
    await assert.rejects(
      () => store.importSafeConfig(badSlot, { currentPluginVersion: '1.2.1' }),
      { message: '配置参数错误' },
    );

    const legacy = structuredClone(backup);
    delete legacy.config.providers.openai.enabled;
    delete legacy.config.routing.plan[0].enabled;
    const imported = await store.importSafeConfig(legacy, { currentPluginVersion: '1.2.1' });
    assert.ok(imported.providers.openai);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('addProvider skips IDs that still have orphaned secrets after importSafeConfig', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-orphan-secret-id-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.saveSecrets();
    const secrets = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    secrets.keys = {
      ...(secrets.keys || {}),
      'my-relay': [
        { id: 'orphan-key-1', label: 'Orphan', secret: 'sk-orphan-1234567890', enabled: true, status: 'unknown' },
      ],
    };
    secrets.balanceCredentials = {
      ...(secrets.balanceCredentials || {}),
      'balance-only': { systemAccessToken: 'tok-orphan-123456' },
    };
    await writeFile(store.secretsPath, JSON.stringify(secrets, null, 2), 'utf8');

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    const relay = await reloaded.addProvider({
      templateId: 'custom',
      name: 'My Relay',
      baseUrl: 'https://relay.example.com/v1',
    });
    assert.equal(relay.id, 'my-relay-2');
    assert.equal(reloaded.getPublicKeys(relay.id).length, 0);
    assert.equal(reloaded.getPublicKeys('my-relay').length, 1);

    const balanceOnly = await reloaded.addProvider({
      templateId: 'custom',
      name: 'Balance Only',
      baseUrl: 'https://balance.example.com/v1',
    });
    assert.equal(balanceOnly.id, 'balance-only-2');
    assert.equal(Object.hasOwn(reloaded.secrets.balanceCredentials, balanceOnly.id), false);
    assert.equal(reloaded.secrets.balanceCredentials['balance-only']?.systemAccessToken, 'tok-orphan-123456');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('selectCandidateKeys keeps exhausted keys with invalid cooldownUntil blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-exhausted-invalid-cooldown-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-cooldown-1111111111' });
    const keyId = store.getPublicKeys(provider.id)[0].id;
    const setKeyFields = (patch) => {
      const item = store.secrets.keys[provider.id].find((k) => k.id === keyId);
      Object.assign(item, patch);
    };

    setKeyFields({ status: 'exhausted', cooldownUntil: 'not-a-date' });
    assert.deepEqual(store.selectCandidateKeys(provider.id), []);

    setKeyFields({
      status: 'exhausted',
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.deepEqual(store.selectCandidateKeys(provider.id), []);

    setKeyFields({
      status: 'exhausted',
      cooldownUntil: new Date(Date.now() - 60_000).toISOString(),
    });
    assert.equal(store.selectCandidateKeys(provider.id).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('updateUpdater preserves existing updater channel when patch.channel is omitted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-updater-channel-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.updater.channel, 'stable');

    await store.updateUpdater({ channel: 'prerelease' });
    assert.equal(store.config.updater.channel, 'prerelease');

    await store.updateUpdater({ repo: 'EncoTime/Model_Scheduler' });
    assert.equal(store.config.updater.channel, 'prerelease');

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.equal(reloaded.config.updater.channel, 'prerelease');

    await store.updateUpdater({ channel: 'stable' });
    assert.equal(store.config.updater.channel, 'stable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('appendRun leaves in-memory runs unchanged when write fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-append-run-failure-'));
  let readonlyDir = null;
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.appendRun({ id: 'run-keep', startedAt: '2026-01-01T00:00:00.000Z' });
    assert.deepEqual(store.getRuns().map((r) => r.id), ['run-keep']);

    const canEnforceReadOnly =
      process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0);
    if (!canEnforceReadOnly) {
      t.skip('Read-only directory write failure simulation requires a non-root POSIX user');
      return;
    }

    readonlyDir = await mkdtemp(join(tmpdir(), 'ms-append-run-readonly-'));
    const readonlyRunsPath = join(readonlyDir, 'runs.json');
    await writeFile(readonlyRunsPath, JSON.stringify(store.runs), 'utf8');
    store.runsPath = readonlyRunsPath;

    await chmod(readonlyDir, 0o500);
    try {
      await assert.rejects(() => store.appendRun({ id: 'run-fail', startedAt: '2026-01-02T00:00:00.000Z' }));
    } finally {
      await chmod(readonlyDir, 0o700);
    }

    assert.deepEqual(store.getRuns().map((r) => r.id), ['run-keep']);
    const disk = JSON.parse(await readFile(readonlyRunsPath, 'utf8'));
    assert.deepEqual(disk.map((r) => r.id), ['run-keep']);
  } finally {
    if (readonlyDir) {
      await chmod(readonlyDir, 0o700).catch(() => {});
      await rm(readonlyDir, { recursive: true, force: true });
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('saveRuns reconciles with externally cleared runs instead of resurrecting stale in-memory runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-save-runs-reconcile-'));
  try {
    const storeA = new SchedulerStore(dir);
    await storeA.init();
    await storeA.appendRun({ id: 'run-old', startedAt: '2026-01-01T00:00:00.000Z' });

    const storeB = new SchedulerStore(dir);
    await storeB.init();
    await storeB.clearRuns();

    assert.deepEqual(storeA.getRuns().map((r) => r.id), ['run-old']);
    assert.deepEqual(JSON.parse(await readFile(storeA.runsPath, 'utf8')), []);

    await storeA.saveRuns();
    assert.deepEqual(storeA.getRuns(), []);
    assert.deepEqual(JSON.parse(await readFile(storeA.runsPath, 'utf8')), []);

    const reloaded = new SchedulerStore(dir);
    await reloaded.init();
    assert.deepEqual(reloaded.getRuns(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_withCrossProcessLock stale eviction requires unchanged token and inode/mtime snapshot under contention', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-lock-stale-contention-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await writeFile(store.lockPath, '1:1:stale-token\n', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(store.lockPath, oldTime, oldTime);

    let active = 0;
    let maxActive = 0;
    let completed = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        store._withCrossProcessLock(
          async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            completed++;
            await new Promise((r) => setTimeout(r, 5));
            const held = await readFile(store.lockPath, 'utf8');
            assert.match(held.trim(), /^\d+:\d+:[0-9a-f-]+$/u);
            active--;
          },
          { staleMs: 500 },
        ),
      ),
    );

    assert.equal(completed, 4);
    assert.equal(maxActive, 1);
    await assert.rejects(() => readFile(store.lockPath, 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_statFingerprint reports missing on ENOENT and _reloadConfigIfChangedUnlocked propagates genuine FS read errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-config-fs-error-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(await store._statFingerprint(join(dir, 'does-not-exist.json')), 'missing');

    await rm(store.configPath, { force: true });
    await mkdir(store.configPath);
    store._configFp = 'stale-fingerprint';

    await assert.rejects(() => store._reloadConfigIfChangedUnlocked());
    await assert.rejects(() => store._mutateConfig(() => { store.config.uiLanguage = 'en'; }));
    assert.equal((await stat(store.configPath)).isDirectory(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_withCrossProcessLock evicts dead-PID locks, honors live PID locks, and heartbeats long-held locks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-lock-liveness-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // Dead-owner lock is evicted immediately even when freshly written.
    await writeFile(store.lockPath, `999999:${Date.now()}:dead-owner\n`, 'utf8');
    let ran = false;
    await store._withCrossProcessLock(
      async () => {
        ran = true;
      },
      { timeoutMs: 1000, staleMs: 60_000 },
    );
    assert.equal(ran, true);

    // Live-owner lock is not evicted while fresh relative to staleMs.
    await writeFile(store.lockPath, `${process.pid}:${Date.now()}:live-owner\n`, 'utf8');
    await assert.rejects(
      () =>
        store._withCrossProcessLock(async () => {}, {
          timeoutMs: 80,
          staleMs: 60_000,
        }),
      (err) => err?.code === 'ELOCKTIMEOUT',
    );
    await rm(store.lockPath, { force: true });

    // Holding longer than staleMs keeps renewing lock mtime via heartbeat.
    let mtimeAtStart = 0;
    let mtimeAtEnd = 0;
    await store._withCrossProcessLock(
      async () => {
        mtimeAtStart = (await stat(store.lockPath)).mtimeMs;
        await new Promise((r) => setTimeout(r, 350));
        mtimeAtEnd = (await stat(store.lockPath)).mtimeMs;
      },
      { timeoutMs: 1000, staleMs: 120 },
    );
    assert.ok(mtimeAtEnd > mtimeAtStart, 'heartbeat should renew lock mtime during long operations');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_mutateConfig and _mutateSecrets leave in-memory state clean when atomic writes fail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-mutate-staging-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek' });
    await store.addKey(provider.id, { label: 'Existing', secret: 'sk-staging-existing-1234' });

    const configBefore = store.getConfig();
    const configFpBefore = store._configFp;
    const configDiskBefore = await readFile(store.configPath, 'utf8');
    const origWriteConfig = store._writeConfigUnlocked;
    store._writeConfigUnlocked = async () => {
      throw new Error('simulated config write failure');
    };
    await assert.rejects(
      () =>
        store._mutateConfig(() => {
          store.config.uiLanguage = 'en';
          return 'should-not-commit';
        }),
      /simulated config write failure/u,
    );
    store._writeConfigUnlocked = origWriteConfig;
    assert.deepEqual(store.getConfig(), configBefore);
    assert.equal(store._configFp, configFpBefore);
    assert.equal(await readFile(store.configPath, 'utf8'), configDiskBefore);

    const secretsBefore = structuredClone(store.secrets);
    const origWriteSecrets = store._writeSecretsUnlocked;
    store._writeSecretsUnlocked = async () => {
      throw new Error('simulated secrets write failure');
    };
    await assert.rejects(
      () =>
        store._mutateSecrets(() => {
          store.secrets.keys[provider.id].push({
            id: 'temp-fail',
            label: 'Temp',
            secret: 'sk-staging-temp-5678',
          });
          return 'should-not-commit';
        }),
      /simulated secrets write failure/u,
    );
    store._writeSecretsUnlocked = origWriteSecrets;
    assert.deepEqual(store.secrets, secretsBefore);
    assert.equal(store.secrets.keys[provider.id].length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_mutateConfigAndSecrets rolls back config.json when secrets.json write fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dual-rollback-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek' });
    const configDiskBefore = await readFile(store.configPath, 'utf8');
    const configFpBefore = store._configFp;
    const languageBefore = store.config.uiLanguage;

    const origWriteSecrets = store._writeSecretsUnlocked;
    store._writeSecretsUnlocked = async () => {
      throw new Error('simulated secrets write failure');
    };
    await assert.rejects(
      () =>
        store._mutateConfigAndSecrets(() => {
          store.config.uiLanguage = 'en';
          store.secrets.roundRobinCursor[provider.id] = 7;
          return { configDirty: true, secretsDirty: true, value: 'partial' };
        }),
      /simulated secrets write failure/u,
    );
    store._writeSecretsUnlocked = origWriteSecrets;

    assert.equal(store.config.uiLanguage, languageBefore);
    assert.equal(store.secrets.roundRobinCursor[provider.id], undefined);
    assert.equal(store._configFp, await store._statFingerprint(store.configPath));
    assert.notEqual(store._configFp, configFpBefore);
    const configDiskAfter = JSON.parse(await readFile(store.configPath, 'utf8'));
    assert.deepEqual(configDiskAfter, JSON.parse(configDiskBefore));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deleting secrets.json resets in-memory secrets so subsequent mutations never resurrect deleted keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-secrets-missing-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek' });
    await store.addKey(provider.id, { label: 'Old', secret: 'sk-old-deleted-key-1234' });
    assert.equal(store.getExpandedSecretVariants().length > 0, true);

    await rm(store.secretsPath, { force: true });
    await store.reloadIfChanged();
    assert.deepEqual(store.secrets.keys, {});
    assert.deepEqual(store.secrets.balanceCredentials, {});
    assert.equal(store._cachedSecretVariants, null);
    assert.equal(store.getPublicKeys(provider.id).length, 0);

    await store.addKey(provider.id, { label: 'New', secret: 'sk-new-after-delete-5678' });
    const disk = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    assert.equal(disk.keys[provider.id].length, 1);
    assert.equal(disk.keys[provider.id][0].label, 'New');
    assert.ok(!JSON.stringify(disk).includes('sk-old-deleted-key-1234'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('recordKeyOutcome retains newer authoritative disk round-robin cursor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-rr-cursor-newer-disk-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'openai', name: 'Cursor Pool' });
    await store.updateProvider(provider.id, { rotationMode: 'round_robin' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-rr-new-1111111111' });
    await store.addKey(provider.id, { label: 'K2', secret: 'sk-rr-new-2222222222' });
    await store.addKey(provider.id, { label: 'K3', secret: 'sk-rr-new-3333333333' });
    const firstPick = store.selectCandidateKeys(provider.id)[0];
    assert.equal(firstPick.label, 'K1');
    assert.equal(store.secrets.roundRobinCursor[provider.id], 1);

    const onDisk = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    onDisk.roundRobinCursor = { [provider.id]: 2 };
    onDisk.updatedAt = new Date(Date.now() + 1000).toISOString();
    await writeFile(store.secretsPath, JSON.stringify(onDisk, null, 2) + '\n', 'utf8');

    await store.recordKeyOutcome(provider.id, firstPick.id, { ok: true, latencyMs: 12 });
    assert.equal(store.secrets.roundRobinCursor[provider.id], 2);
    const saved = JSON.parse(await readFile(store.secretsPath, 'utf8'));
    assert.equal(saved.roundRobinCursor[provider.id], 2);
    assert.equal(saved.keys[provider.id].find((k) => k.id === firstPick.id).successCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('getPublicKeys and diagnostics exclude active cooldownUntil keys from healthy count regardless of status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cooldown-healthy-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek' });
    const { added } = await store.addKey(provider.id, { label: 'K1', secret: 'sk-cooldown-active-1234' });
    const rawKey = store.secrets.keys[provider.id].find((k) => k.id === added.id);
    rawKey.status = 'healthy';
    rawKey.cooldownUntil = new Date(Date.now() + 60_000).toISOString();
    rawKey.lastError = '429 rate limited';

    const pub = store.getPublicKeys(provider.id);
    assert.equal(pub[0].status, 'cooldown');
    assert.ok(pub[0].cooldownUntil);
    assert.ok(pub[0].cooldownRemainingSec > 0);
    assert.equal(store.selectCandidateKeys(provider.id, { advanceCursor: false }).length, 0);

    const report = buildDiagnosticsReport({
      config: store.getConfig(),
      publicKeys: { [provider.id]: pub },
      cliStates: {},
      runs: [],
    });
    assert.equal(report.providers[provider.id].healthyKeyCount, 0);

    const rawReport = buildDiagnosticsReport({
      config: store.getConfig(),
      publicKeys: {
        [provider.id]: [
          {
            id: 'raw-key',
            enabled: true,
            status: 'healthy',
            cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      },
      cliStates: {},
      runs: [],
    });
    assert.equal(rawReport.providers[provider.id].healthyKeyCount, 0);

    rawKey.status = 'cooldown';
    rawKey.cooldownUntil = new Date(Date.now() - 1000).toISOString();
    const recovered = store.getPublicKeys(provider.id);
    assert.equal(recovered[0].status, 'healthy');
    const recoveredReport = buildDiagnosticsReport({
      config: store.getConfig(),
      publicKeys: { [provider.id]: recovered },
      cliStates: {},
      runs: [],
    });
    assert.equal(recoveredReport.providers[provider.id].healthyKeyCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bulkImportKeys deduplicates existing and in-batch keys with Set-based lookup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-bulk-set-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek' });
    await store.addKey(provider.id, { label: 'Existing', secret: 'sk-bulk-existing-1234' });

    const result = await store.bulkImportKeys(
      provider.id,
      [
        'Label One | sk-bulk-new-one-1234',
        'sk-bulk-new-one-1234',
        'sk-bulk-existing-1234',
        'short',
        'Label Two, sk-bulk-new-two-5678',
        'Label Two Dup, sk-bulk-new-two-5678',
      ].join('\n'),
    );
    assert.equal(result.addedCount, 2);
    assert.equal(result.skippedCount, 4);
    const pool = store.secrets.keys[provider.id];
    assert.deepEqual(pool.map((k) => k.label), ['Existing', 'Label One', 'Label Two']);
    assert.deepEqual(pool.map((k) => k.secret), [
      'sk-bulk-existing-1234',
      'sk-bulk-new-one-1234',
      'sk-bulk-new-two-5678',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('24h rolling key outcome stats count only recent events, prune expired records, and reset cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-key-24h-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const provider = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-24h-test-1234567890' });
    const keyId = store.getPublicKeys(provider.id)[0].id;

    const baseNow = Date.parse('2026-12-22T10:00:00.000Z');
    const oldTs = baseNow - KEY_OUTCOME_WINDOW_MS - 60_000;
    const recentTs = baseNow - 2 * 60 * 60 * 1000;

    await store.recordKeyOutcome(provider.id, keyId, {
      ok: false,
      latencyMs: 120,
      failure: { penalizeKey: true, summary: '429 rate limited' },
      now: oldTs,
    });
    await store.recordKeyOutcome(provider.id, keyId, { ok: true, latencyMs: 80, now: recentTs });
    await store.recordKeyOutcome(provider.id, keyId, {
      ok: false,
      latencyMs: 90,
      failure: { penalizeKey: true, summary: '429 rate limited' },
      now: baseNow,
    });

    // Expired old failure was physically pruned on write
    const stored = store.secrets.keys[provider.id][0];
    assert.equal(stored.outcomeEvents.length, 2);
    assert.equal(stored.successCount, 1);
    assert.equal(stored.failCount, 1);

    // Pure getPublicKeys projects counts accurately against injected now
    const pubNow = store.getPublicKeys(provider.id, baseNow)[0];
    assert.equal(pubNow.successCount, 1);
    assert.equal(pubNow.failCount, 1);
    const pubLater = store.getPublicKeys(provider.id, baseNow + KEY_OUTCOME_WINDOW_MS + 1000)[0];
    assert.equal(pubLater.successCount, 0);
    assert.equal(pubLater.failCount, 0);
    // Still unmutated in memory
    assert.equal(stored.outcomeEvents.length, 2);

    // Legacy record without outcomeEvents expires on computeKeyOutcomeCounts and init()
    const legacyExpired = computeKeyOutcomeCounts(
      { successCount: 5, failCount: 3, lastCheckedAt: new Date(oldTs).toISOString() },
      baseNow,
    );
    assert.equal(legacyExpired.successCount, 0);
    assert.equal(legacyExpired.failCount, 0);
    assert.equal(legacyExpired.legacyExpired, true);

    // Reset clears 24h events and counts
    await store.updateKeyMeta(provider.id, keyId, { resetState: true });
    const resetItem = store.secrets.keys[provider.id][0];
    assert.deepEqual(resetItem.outcomeEvents, []);
    assert.equal(resetItem.successCount, 0);
    assert.equal(resetItem.failCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('importSafeConfig rolls back in-memory config and cooldowns when write fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-import-rollback-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const originalLang = store.config.uiLanguage;
    const originalReserve = store.config.failover.agyReservePercent;
    store.setProviderCooldown('packycode', { cooldownMs: 60_000, reason: 'temp' });
    const backup = store.exportSafeConfig('1.3.0');
    backup.config.failover.agyReservePercent = 25;
    backup.config.uiLanguage = 'en';

    const origWrite = store._writeConfigUnlocked.bind(store);
    store._writeConfigUnlocked = async () => {
      throw new Error('disk full');
    };
    await assert.rejects(() => store.importSafeConfig(backup, { currentPluginVersion: '1.3.0' }), /disk full/u);
    store._writeConfigUnlocked = origWrite;

    assert.equal(store.config.failover.agyReservePercent, originalReserve);
    assert.equal(store.config.uiLanguage, originalLang);
    assert.ok(store.getProviderCooldown('packycode'), 'cooldowns must be restored on import write failure');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveSlotCooldownModelKey and clearProviderCooldown preserve sibling cooldowns on empty key', async () => {
  assert.equal(
    resolveSlotCooldownModelKey(
      { quotaGroup: 'q-slot', model: 'm-slot' },
      { quotaGroupOverride: 'q-prov', defaultModel: 'm-prov' },
    ),
    'q-slot',
  );
  assert.equal(
    resolveSlotCooldownModelKey(
      { quotaGroup: '', model: 'm-slot' },
      { quotaGroupOverride: 'q-prov', defaultModel: 'm-prov' },
    ),
    'q-prov',
  );
  assert.equal(
    resolveSlotCooldownModelKey(
      { quotaGroup: '', model: 'm-slot' },
      { quotaGroupOverride: '', defaultModel: 'm-prov' },
    ),
    'm-slot',
  );
  assert.equal(
    resolveSlotCooldownModelKey(
      { quotaGroup: '', model: '' },
      { quotaGroupOverride: '', defaultModel: 'm-prov' },
    ),
    'm-prov',
  );
  assert.equal(resolveSlotCooldownModelKey({ quotaGroup: '', model: '' }, { defaultModel: '' }), '');

  const dir = await mkdtemp(join(tmpdir(), 'ms-cooldown-empty-key-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    store.setProviderCooldown('prov:', { cooldownMs: 60_000, reason: 'blank' });
    store.setProviderCooldown('prov:model-a', { cooldownMs: 60_000, reason: 'a' });
    store.setProviderCooldown('prov:model-b', { cooldownMs: 60_000, reason: 'b' });

    store.clearProviderCooldown('prov', '');
    assert.equal(store.getProviderCooldown('prov:'), null);
    assert.ok(store.getProviderCooldown('prov:model-a'));
    assert.ok(store.getProviderCooldown('prov:model-b'));

    store.clearProviderCooldown('prov');
    assert.equal(store.getProviderCooldown('prov:model-a'), null);
    assert.equal(store.getProviderCooldown('prov:model-b'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('countEligibleStageModels excludes http, gemini (when preferCliOnly), and PAYG opencode slots', () => {
  const providers = {
    cliOk: { enabled: true, kind: 'payg', wireApi: 'chat', defaultModel: 'm1' },
    gem: { enabled: true, kind: 'payg', wireApi: 'gemini', defaultModel: 'gemini-2.5' },
    subOc: { enabled: true, kind: 'subscription', cli: 'opencode', wireApi: 'chat', defaultModel: 'oc-sub' },
  };
  const slots = [
    { providerId: 'cliOk', model: 'm1', runner: 'codex', enabled: true },
    { providerId: 'cliOk', model: 'm2', runner: 'http', enabled: true },
    { providerId: 'cliOk', model: 'm3', runner: 'opencode', enabled: true },
    { providerId: 'gem', model: 'gemini-2.5', runner: 'auto', enabled: true },
    { providerId: 'subOc', model: 'oc-sub', runner: 'opencode', enabled: true },
  ];
  assert.equal(countEligibleStageModels(slots, providers, { mode: 'parallel', preferCliOnly: false }), 4);
  assert.equal(countEligibleStageModels(slots, providers, { mode: 'parallel', preferCliOnly: true }), 2);
});

test('containsSecretFragment blocks all tracked prefixes across backup, trigger, log dir, and CLI path without false positives', async () => {
  const secrets = [
    'sk-proj-1234567890abcdef',
    'oc_sk_1234567890abcdef',
    'AIzaSyDummyKeyValue1234567890123456',
    'hf_1234567890abcdefghij',
    'xai-1234567890abcdefghij',
    'ghp_1234567890abcdefghij',
    'github_pat_1234567890abcdefghij',
  ];
  for (const s of secrets) {
    assert.equal(containsSecretFragment(s), true, `should match ${s}`);
    assert.throws(() => validateTriggerPhrase(`prefix ${s}`), /触发词不能包含密钥片段/u);
    assert.equal(isValidLogDir(`/tmp/${s}`, { platform: 'linux' }), false, `logDir ${s}`);
    assert.equal(validateConfiguredCliPath(`/usr/local/bin/${s}`, 'linux').ok, false, `cliPath ${s}`);
  }
  for (const safe of ['task-runner', 'disk-tool', 'ask-question-handler', 'my-task-runner-2']) {
    assert.equal(containsSecretFragment(safe), false, `false positive on ${safe}`);
    assert.equal(validateTriggerPhrase(safe), safe);
    assert.equal(isValidLogDir(`/tmp/${safe}`, { platform: 'linux' }), true);
    assert.equal(validateConfiguredCliPath(`/usr/local/bin/${safe}`, 'linux').ok, true);
  }

  const dir = await mkdtemp(join(tmpdir(), 'ms-backup-secret-re-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const backup = store.exportSafeConfig('1.3.13');
    for (const s of secrets) {
      const bad = structuredClone(backup);
      bad.config.providers.agy.defaultModel = s;
      await assert.rejects(
        () => store.importSafeConfig(bad, { currentPluginVersion: '1.3.13' }),
        { message: '配置参数错误' },
        `backup should reject ${s}`,
      );
    }
    const ok = structuredClone(backup);
    ok.config.providers.agy.defaultModel = 'task-runner';
    const imported = await store.importSafeConfig(ok, { currentPluginVersion: '1.3.13' });
    assert.equal(imported.providers.agy.defaultModel, 'task-runner');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('app_cli_install and app_cli_set_homebrew respect config lock while running, and app_import_config surfaces ELOCKTIMEOUT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-mcp-lock-import-'));
  const srv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'lock-import-test', version: '1.0.0' });
  try {
    await Promise.all([srv.server.connect(s), client.connect(c)]);
    const origGetActive = srv.router.getActiveRunsSummary.bind(srv.router);
    srv.router.getActiveRunsSummary = () => [{ id: 'run-busy-1', stage: 'implement' }];

    const hbRes = await client.callTool({ name: 'app_cli_set_homebrew', arguments: { preferHomebrew: false } });
    assert.equal(hbRes.isError, true);
    assert.equal(hbRes.structuredContent?.code, 'CONFIG_LOCKED_WHILE_RUNNING');

    const instRes = await client.callTool({ name: 'app_cli_install', arguments: { cliId: 'codex' } });
    assert.equal(instRes.isError, true);
    assert.equal(instRes.structuredContent?.code, 'CONFIG_LOCKED_WHILE_RUNNING');

    srv.router.getActiveRunsSummary = origGetActive;
    const origImport = srv.store.importSafeConfig.bind(srv.store);
    srv.store.importSafeConfig = async () => {
      const err = new Error('Timed out acquiring config lock');
      err.code = 'ELOCKTIMEOUT';
      throw err;
    };
    const lockErrRes = await client.callTool({ name: 'app_import_config', arguments: { jsonText: '{}' } });
    assert.equal(lockErrRes.isError, true);
    assert.match(lockErrRes.content[0].text, /Timed out acquiring config lock/u);
    srv.store.importSafeConfig = origImport;
  } finally {
    await client.close();
    await srv.logger.flush();
    await srv.store.flushWrites();
    await rm(dir, { recursive: true, force: true });
  }
});

test('3rd-pass store & MCP fixes: immutable templateId/subscription cli, validation guards, cross-surface reloads, import clis/agyQuota, and cache clears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-3rd-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = '1';
  try {
    const srv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'store-3rd-test', version: '1.0.0' });
    await Promise.all([srv.server.connect(s), client.connect(c)]);

    // 1. templateId is immutable on agy and PAYG providers; malformed patch fields ignored
    await srv.store.updateProvider('agy', { templateId: 'packycode' });
    assert.notEqual(srv.store.config.providers.agy.templateId, 'packycode');
    const openai = await srv.store.addProvider({ templateId: 'openai', name: 'OpenAI Immutable' });
    await srv.store.updateProvider(openai.id, { rotationMode: 'round_robin' });
    await srv.store.updateProvider(openai.id, {
      templateId: 'opencode',
      fetchedModels: 'invalid',
      rotationMode: null,
    });
    assert.equal(srv.store.config.providers[openai.id].kind, 'payg');
    assert.equal(srv.store.config.providers[openai.id].cli, 'auto');
    assert.equal(srv.store.config.providers[openai.id].rotationMode, 'round_robin');
    await assert.rejects(() => srv.store.updateProvider(openai.id, { cli: 'opencode' }), /opencode/iu);

    // 2. Empty providerId rejected by app_clear_provider_cooldown
    srv.store.setProviderCooldown('agy:', { status: 'cooldown', cooldownMs: 60_000, reason: 'test' });
    const emptyCd = await client.callTool({ name: 'app_clear_provider_cooldown', arguments: { providerId: '' } });
    assert.equal(emptyCd.isError, true);
    assert.ok(srv.store.getProviderCooldown('agy:'));

    // 3. Missing required action args rejected on app_manage_triggers & app_manage_keys
    const addT = await client.callTool({ name: 'app_manage_triggers', arguments: { action: 'add', phrase: 't-check' } });
    const tid = addT.structuredContent.config.triggers.find((t) => t.phrase === 't-check').id;
    const badToggle = await client.callTool({ name: 'app_manage_triggers', arguments: { action: 'toggle', id: tid } });
    assert.equal(badToggle.isError, true);
    assert.equal(srv.store.config.triggers.find((t) => t.id === tid).enabled, true);

    await srv.store.addKey(openai.id, { label: 'K1', secret: 'sk-1111111111111111' });
    const k1 = srv.store.secrets.keys[openai.id][0].id;
    const badMove = await client.callTool({ name: 'app_manage_keys', arguments: { action: 'move', providerId: openai.id, keyId: k1 } });
    assert.equal(badMove.isError, true);
    const badRot = await client.callTool({ name: 'app_manage_keys', arguments: { action: 'set_rotation', providerId: openai.id } });
    assert.equal(badRot.isError, true);
    assert.equal(srv.store.config.providers[openai.id].rotationMode, 'round_robin');

    // 4. Cross-surface reload before app_save_balance_auth & app_manage_triggers
    const cliStore = new SchedulerStore(dir, { hostSurface: 'cli' });
    await cliStore.init();
    const cliAdded = await cliStore.addProvider({ templateId: 'packycode', name: 'CliPacky' });
    await cliStore.updateTriggerMode('global');
    const balSave = await client.callTool({
      name: 'app_save_balance_auth',
      arguments: { providerId: cliAdded.id, userId: '1', systemAccessToken: 'sys-123456' },
    });
    assert.notEqual(balSave.isError, true);
    const yldRes = await client.callTool({
      name: 'app_manage_triggers',
      arguments: { action: 'set_orchestrator_yield', yieldToOrchestrator: false },
    });
    assert.equal(yldRes.structuredContent.config.orchestratorYield.global, false);
    assert.equal(yldRes.structuredContent.config.orchestratorYield.keywords, true);

    // 5. app_import_config returns clis (preserving unchanged CLI readiness, invalidating changed cliPaths) & agyQuota
    srv.cliManager.cache.set('agy', {
      detectedAtMs: Date.now(),
      latestCheckedAtMs: 0,
      state: {
        id: 'agy',
        name: 'Antigravity CLI',
        installed: true,
        version: '1.6.3',
        latestVersion: null,
        updateAvailable: false,
        executable: '/usr/local/bin/agy',
        displayPath: '/usr/local/bin/agy',
        customPath: '',
        source: 'homebrew',
        canAutoInstall: true,
        canAutoUninstall: true,
        installHint: '',
        checkedAt: new Date().toISOString(),
      },
    });
    const exp = await client.callTool({ name: 'app_export_config', arguments: {} });
    const backup = structuredClone(exp.structuredContent.backup);
    backup.config.cliPaths.codex = '/opt/imported/codex';
    const imp = await client.callTool({ name: 'app_import_config', arguments: { jsonText: JSON.stringify(backup) } });
    assert.equal(imp.structuredContent.ok, true);
    assert.equal(imp.structuredContent.clis?.agy?.installed, true);
    assert.equal(imp.structuredContent.clis?.agy?.version, '1.6.3');
    assert.equal(imp.structuredContent.clis?.codex?.customPath, '/opt/imported/codex');
    assert.equal(imp.structuredContent.clis?.codex?.installed, false);
    assert.ok('agyQuota' in imp.structuredContent);

    // 6. wireApi change clears providerBalanceCache; disabling opencode clears opencodeQuotaCache
    const zen = await srv.store.addProvider({ templateId: 'opencode-zen', name: 'ZenClear' });
    await srv.providerBalanceCache.refreshProvider({
      provider: zen,
      baseUrl: zen.defaultBaseUrl,
      keyEntries: [{ id: 'zk', secret: 'oc_sk_1234567890', enabled: true }],
      forceRefresh: true,
      fetchImpl: async () => new Response('{}', { status: 404 }),
    });
    assert.ok(srv.providerBalanceCache.getAll()[zen.id]);
    await client.callTool({ name: 'app_save_provider', arguments: { providerId: zen.id, patch: { wireApi: 'anthropic' } } });
    assert.equal(srv.providerBalanceCache.getAll()[zen.id], undefined);

    const oc = await srv.store.addProvider({ templateId: 'opencode', name: 'OcClear' });
    srv.opencodeQuotaCache.cached = { ok: true, windows: [], fetchedAtMs: Date.now() };
    await client.callTool({ name: 'app_save_provider', arguments: { providerId: oc.id, patch: { enabled: false } } });
    assert.equal(srv.opencodeQuotaCache.getCached(), null);

    // 7. app_refresh_agy_quota clears cooldown on unrestricted ADC empty groups
    srv.store.setProviderCooldown('agy:', { status: 'cooldown', cooldownMs: 60_000, reason: 'stale' });
    srv.agyQuotaCache.getQuota = async () => ({ ok: true, authMode: 'adc', groups: [], fetchedAt: new Date().toISOString() });
    await client.callTool({ name: 'app_refresh_agy_quota', arguments: { forceRefresh: true } });
    assert.equal(srv.store.getProviderCooldown('agy:'), null);

    // 8. get_routing_summary exposes triggerMode & orchestratorYield
    const summary = await client.callTool({ name: 'get_routing_summary', arguments: {} });
    assert.equal(summary.structuredContent.triggerMode, 'global');
    assert.deepEqual(summary.structuredContent.orchestratorYield, { keywords: true, global: false });

    await client.close();
  } finally {
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
  }
});

test('Round 1 server & MCP Apps contracts: resource _meta.ui, cachedUiHtml size invalidation, quota refreshError, and uncached homebrewAvailable', async () => {
  const { writeFile, utimes } = await import('node:fs/promises');
  const { CliManager } = await import('../src/server/cli-manager.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-r1-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = '1';
  try {
    const htmlPath = join(dir, 'app.html');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await writeFile(htmlPath, '<html>v1</html>', 'utf8');
    await utimes(htmlPath, fixedTime, fixedTime);

    const srv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app', uiHtmlPath: htmlPath });
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'store-r1-test', version: '1.0.0' });
    await Promise.all([srv.server.connect(s), client.connect(c)]);

    const r1 = await client.readResource({ uri: 'ui://model-scheduler/app.html' });
    assert.equal(r1.contents[0]._meta?.ui?.prefersBorder, false);
    assert.deepEqual(r1.contents[0]._meta?.ui?.permissions?.clipboardWrite, {});
    assert.deepEqual(r1.contents[0]._meta?.ui?.csp?.connectDomains, []);

    await writeFile(htmlPath, '<html>version-2-longer</html>', 'utf8');
    await utimes(htmlPath, fixedTime, fixedTime);
    const r2 = await client.readResource({ uri: 'ui://model-scheduler/app.html' });
    assert.equal(r2.contents[0].text, '<html>version-2-longer</html>');

    const prevSnap = {
      ok: true,
      authMode: 'oauth',
      groups: [{ group: 'Gemini Models', minRemainingPercent: 80 }],
      fetchedAt: '2026-01-01T00:00:00.000Z',
      fetchedAtMs: Date.now() - 1000,
    };
    srv.agyQuotaCache.snapshot = prevSnap;
    srv.agyQuotaCache.getQuota = async () => ({ ...prevSnap, lastError: 'Simulated timeout' });
    const agyRes = await client.callTool({ name: 'app_refresh_agy_quota', arguments: { forceRefresh: true } });
    assert.equal(agyRes.structuredContent.fetchedFresh, false);
    assert.equal(agyRes.structuredContent.refreshError, 'Simulated timeout');

    const ocSnap = {
      ok: true,
      windows: [{ window: '5h', remainingPercent: 80 }],
      fetchedAt: '2026-01-01T00:00:00.000Z',
      fetchedAtMs: Date.now() - 1000,
    };
    srv.opencodeQuotaCache.cached = ocSnap;
    srv.opencodeQuotaCache.getQuota = async () => ({ ...ocSnap, lastError: 'Simulated 502' });
    const ocRes = await client.callTool({ name: 'app_refresh_opencode_quota', arguments: { forceRefresh: true } });
    assert.equal(ocRes.structuredContent.fetchedFresh, false);
    assert.equal(ocRes.structuredContent.refreshError, 'Simulated 502');

    const cm = new CliManager(srv.store);
    const uncached = cm.getCachedStates();
    assert.equal(typeof uncached.agy.homebrewAvailable, 'boolean');

    await client.close();
  } finally {
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
  }
});

test('Round 3 MCP & store guards: pre-aborted signal, blank task/spec, UNC workspace, non-UI clients, preserveCooldowns, set_rotation, and custom opencode rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-r3-'));
  const ws = await mkdtemp(join(tmpdir(), 'ms-ws-r3-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = '1';
  const srv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'antigravity-app', version: '1.0.0' });
  try {
    await Promise.all([srv.server.connect(s), client.connect(c)]);

    // Pre-aborted signal & whitespace-only task must not call router.startRun
    let startCalled = false;
    const origStart = srv.router.startRun.bind(srv.router);
    srv.router.startRun = (...a) => {
      startCalled = true;
      return origStart(...a);
    };
    const tools = srv.server._registeredTools;
    const ac = new AbortController();
    ac.abort();
    const preAborted = await tools.run_detail_plan.handler({ task: 'hello', workspacePath: ws }, { signal: ac.signal });
    assert.equal(startCalled, false);
    assert.equal(preAborted.structuredContent?.status, 'aborted');

    const blankTask = await tools.run_detail_plan.handler({ task: '   \n\t ', workspacePath: ws }, {});
    assert.equal(startCalled, false);
    assert.equal(blankTask.structuredContent?.status, 'client_error');

    const blankSpec = await tools.run_code_implement.handler({ task: 'ok', spec: '  ', workspacePath: ws }, {});
    assert.equal(startCalled, false);
    assert.equal(blankSpec.structuredContent?.status, 'client_error');

    const uncRes = await tools.run_detail_plan.handler({ task: 'ok', workspacePath: '//evil-host/share/dir' }, {});
    assert.equal(uncRes.isError, true);
    assert.match(uncRes.content[0].text, /UNC/u);
    srv.router.startRun = origStart;

    // Non-UI client names with spaces are blocked
    srv.server.server.getClientCapabilities = () => ({});
    for (const badName of ['Antigravity CLI', 'Antigravity IDE', 'Claude Code', 'VS Code', 'Visual Studio Code']) {
      srv.server.server.getClientVersion = () => ({ name: badName, version: '1.0.0' });
      const res = await tools.app_get_state.handler({}, {});
      assert.equal(res.isError, true, `${badName} must be blocked from app_get_state`);
    }
    srv.server.server.getClientVersion = () => ({ name: 'antigravity-app', version: '1.0.0' });

    // preserveCooldowns keeps cooldown intact on catalog-only updateProvider
    await srv.store.setProviderCooldown('agy', Date.now() + 60_000, 'cd_test');
    await srv.store.updateProvider('agy', { fetchedModels: ['gemini-2.5-pro'] }, { preserveCooldowns: true });
    assert.ok(srv.store.getProviderCooldown('agy'));

    // set_rotation rejected on non-payg provider and preserves cooldown
    const rotRes = await tools.app_manage_keys.handler(
      { providerId: 'agy', action: 'set_rotation', rotationMode: 'round_robin' },
      {},
    );
    assert.equal(rotRes.isError, true);
    assert.ok(srv.store.getProviderCooldown('agy'));

    // app_add_provider rejects custom opencode binding
    const addOc = await tools.app_add_provider.handler(
      { name: 'CustomOC', baseUrl: 'https://api.example.com/v1', wireApi: 'chat', cli: 'opencode' },
      {},
    );
    assert.equal(addOc.isError, true);

    // app_cli_install rejects invalid/proto cliId without mutating preferHomebrew
    const origPref = srv.store.config.preferHomebrew;
    const protoInst = await tools.app_cli_install.handler({ cliId: 'toString', preferHomebrew: !origPref }, {});
    assert.equal(protoInst.isError, true);
    assert.equal(srv.store.config.preferHomebrew, origPref);

    await client.close();
  } finally {
    await srv.logger.flush();
    await srv.store.flushWrites();
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(dir, { recursive: true, force: true });
    await rm(ws, { recursive: true, force: true });
  }
});

test('Round 5 store fixes: SSRF/userinfo/control URL blocks, OpenCode single-subscription, null secret key sanitize, corrupt repair, cooldown/penalizeKey, and agy collision guard', async () => {
  const { parseSafeHttpUrl, resolveHostDataSurface, resolveSlotCooldownModelKey } = await import('../src/server/store.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-r5-'));
  try {
    // 1. SSRF / userinfo / control chars
    assert.equal(parseSafeHttpUrl('https://user:secretpass@api.openai.com/v1'), null);
    assert.equal(parseSafeHttpUrl('https://api.openai.com\n/v1'), null);
    assert.equal(parseSafeHttpUrl('http://169.254.170.2/v2/credentials'), null);
    assert.equal(parseSafeHttpUrl('http://metadata.goog/computeMetadata/v1/'), null);
    assert.equal(parseSafeHttpUrl('http://[fe80::1]/'), null);
    assert.equal(parseSafeHttpUrl('http://[64:ff9b::169.254.169.254]/'), null);
    assert.equal(parseSafeHttpUrl('http://[::ffff:0:169.254.169.254]/'), null);
    assert.equal(parseSafeHttpUrl('http://[::a9fe:a9fe]/'), null);
    assert.ok(parseSafeHttpUrl('https://api.openai.com/v1'));

    // 2. Single OpenCode Go subscription & backup privilege escalation rejected
    const s1 = new SchedulerStore(join(dir, 's1'));
    await s1.init();
    await s1.addProvider({ templateId: 'opencode', name: 'Go 1' });
    await assert.rejects(() => s1.addProvider({ templateId: 'opencode', name: 'Go 2' }));
    const bak = s1.exportSafeConfig('1.3.13');
    bak.config.providers.sneaky = {
      id: 'sneaky',
      name: 'Sneaky',
      templateId: 'opencode',
      cli: 'auto',
      kind: 'payg',
      wireApi: 'chat',
    };
    const s1b = new SchedulerStore(join(dir, 's1b'));
    await s1b.init();
    await assert.rejects(() => s1b.importSafeConfig(bak, { currentPluginVersion: '1.3.13' }));

    // 3. agy rename collision rejected
    const bak2 = s1.exportSafeConfig('1.3.13');
    bak2.config.providers.agy.name = 'Placeholder';
    bak2.config.providers.customAgy = {
      id: 'customAgy',
      name: 'Antigravity',
      cli: 'auto',
      kind: 'payg',
      wireApi: 'chat',
    };
    await assert.rejects(() => s1b.importSafeConfig(bak2, { currentPluginVersion: '1.3.13' }));

    // 4. Null entries in secrets.keys sanitized cleanly on load
    const s2Dir = join(dir, 's2');
    await mkdir(s2Dir, { recursive: true });
    await writeFile(
      join(s2Dir, 'secrets.json'),
      JSON.stringify({ schemaVersion: 1, keys: { openai: [null, { id: 'k1', secret: 'sk-1234567890' }] } }),
      'utf8',
    );
    const s2 = new SchedulerStore(s2Dir);
    await s2.init();
    assert.deepEqual(
      s2.getPublicKeys('openai').map((k) => k.id),
      ['k1'],
    );

    // 5. recordKeyOutcome penalizeKey === true & malformed resetAt fallback & past setProviderCooldown
    const prov = await s1b.addProvider({ templateId: 'openai', name: 'OaiTest' });
    const { added } = await s1b.addKey(prov.id, { label: 'K1', secret: 'sk-testkey123456' });
    await s1b.recordKeyOutcome(prov.id, added.id, { ok: false, failure: { summary: 'aborted' } });
    assert.equal(s1b.getPublicKeys(prov.id)[0].failCount, 0);
    await s1b.recordKeyOutcome(prov.id, added.id, {
      ok: false,
      failure: { penalizeKey: true, keyStatus: 'exhausted', resetAt: 'not-a-date', cooldownMs: 1000 },
    });
    assert.equal(s1b.selectCandidateKeys(prov.id, Date.now() + 5000).length, 1);
    s1b.setProviderCooldown('agy:gpt', {
      resetAt: new Date(Date.now() - 5000).toISOString(),
      cooldownMs: 60_000,
      reason: '429',
    });
    assert.ok(s1b.getProviderCooldown('agy:gpt'));

    // 6. Corrupt config.json repaired immediately on init (only 1 .corrupt.* file across restarts)
    const s4Dir = join(dir, 's4');
    await mkdir(s4Dir, { recursive: true });
    await writeFile(join(s4Dir, 'config.json'), '{broken', 'utf8');
    await new SchedulerStore(s4Dir).init();
    await new SchedulerStore(s4Dir).init();
    const { readdir } = await import('node:fs/promises');
    const corruptFiles = (await readdir(s4Dir)).filter((f) => f.startsWith('config.json.corrupt.'));
    assert.equal(corruptFiles.length, 1);

    // 7. resolveHostDataSurface override precedence & whitespace cooldown key
    const surf = resolveHostDataSurface('/fake-home/.gemini/antigravity-cli/plugin_data/model-scheduler', {
      env: { MODEL_SCHEDULER_DATA_DIR: '/custom-override' },
      home: '/fake-home',
      platform: 'darwin',
    });
    assert.equal(surf.hostSurface, 'cli');
    assert.equal(surf.canonicalDataDir, '/custom-override');
    assert.equal(resolveSlotCooldownModelKey({ quotaGroup: '   ', model: 'gpt-5' }), 'gpt-5');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('install-time & live client language detection syncs on change, falls back to en, and respects unchanged manual/legacy choices', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-lang-autodetect-'));
  try {
    // 1. Fresh install with unsupported server locale starts pending with 'en', then syncs with AGY host locale ('ja')
    const freshDir = join(dir, 'fresh-ja');
    const store1 = new SchedulerStore(freshDir, { env: { LANG: 'fr_FR.UTF-8' }, intlLocale: 'fr-FR' });
    await store1.init();
    assert.equal(store1.config.uiLanguage, 'en');
    assert.equal(store1.config.uiLanguageSource, 'pending');
    assert.equal(store1.config.lastClientLocale, '');

    await store1.applyDetectedClientLanguage('ja-JP', { source: 'host' });
    assert.equal(store1.config.uiLanguage, 'ja');
    assert.equal(store1.config.uiLanguageSource, 'auto');
    assert.equal(store1.config.lastClientLocale, 'ja-jp');

    // Subsequent host locale changes sync live (supported -> 'zh', unsupported -> 'en')
    await store1.applyDetectedClientLanguage('zh-CN', { source: 'host' });
    assert.equal(store1.config.uiLanguage, 'zh');
    assert.equal(store1.config.uiLanguageSource, 'auto');
    assert.equal(store1.config.lastClientLocale, 'zh-cn');

    await store1.applyDetectedClientLanguage('fr-FR', { source: 'host' });
    assert.equal(store1.config.uiLanguage, 'en');
    assert.equal(store1.config.uiLanguageSource, 'auto');
    assert.equal(store1.config.lastClientLocale, 'fr-fr');

    // Persisted across restart and unchanged host locale is a no-op
    const store1Reload = new SchedulerStore(freshDir);
    await store1Reload.init();
    assert.equal(store1Reload.config.uiLanguage, 'en');
    assert.equal(store1Reload.config.uiLanguageSource, 'auto');
    assert.equal(store1Reload.config.lastClientLocale, 'fr-fr');

    // 2. Fresh install on unsupported AGY client locale (e.g. de-DE) resolves and persists to English ('en')
    const unsupportedDir = join(dir, 'fresh-de');
    const store2 = new SchedulerStore(unsupportedDir, { env: { LANG: 'zh_CN.UTF-8' } });
    await store2.init();
    assert.equal(store2.config.uiLanguage, 'zh');
    assert.equal(store2.config.uiLanguageSource, 'pending');
    await store2.applyDetectedClientLanguage('de-DE', { source: 'host' });
    assert.equal(store2.config.uiLanguage, 'en');
    assert.equal(store2.config.uiLanguageSource, 'auto');
    assert.equal(store2.config.lastClientLocale, 'de-de');

    // 3. Browser fallback sets 'auto_browser', tracks browser changes, upgrades to 'auto' on host locale, and ignores weaker browser changes afterward
    const fallbackDir = join(dir, 'fresh-browser-then-host');
    const store3 = new SchedulerStore(fallbackDir, { env: { LANG: 'C.UTF-8' } });
    await store3.init();
    await store3.applyDetectedClientLanguage('en-US', { source: 'browser' });
    assert.equal(store3.config.uiLanguage, 'en');
    assert.equal(store3.config.uiLanguageSource, 'auto_browser');
    assert.equal(store3.config.lastClientLocale, 'en-us');
    await store3.applyDetectedClientLanguage('ja-JP', { source: 'browser' });
    assert.equal(store3.config.uiLanguage, 'ja');
    assert.equal(store3.config.uiLanguageSource, 'auto_browser');
    assert.equal(store3.config.lastClientLocale, 'ja-jp');
    await store3.applyDetectedClientLanguage('ko-KR', { source: 'host' });
    assert.equal(store3.config.uiLanguage, 'ko');
    assert.equal(store3.config.uiLanguageSource, 'auto');
    assert.equal(store3.config.lastClientLocale, 'ko-kr');
    // Weaker browser change cannot clobber authoritative host locale
    await store3.applyDetectedClientLanguage('zh-CN', { source: 'browser' });
    assert.equal(store3.config.uiLanguage, 'ko');
    // Authoritative host change DOES sync live
    await store3.applyDetectedClientLanguage('ru-RU', { source: 'host' });
    assert.equal(store3.config.uiLanguage, 'ru');
    assert.equal(store3.config.lastClientLocale, 'ru-ru');

    // 4. Manual language selection stays preserved when client locale is unchanged, and syncs when client locale changes
    const manualDir = join(dir, 'manual-first');
    const store4 = new SchedulerStore(manualDir, { env: { LANG: 'C.UTF-8' } });
    await store4.init();
    await store4.updateUiLanguage('ru');
    assert.equal(store4.config.uiLanguage, 'ru');
    assert.equal(store4.config.uiLanguageSource, 'user');
    // First host report baselines lastClientLocale without overriding manual 'ru'
    await store4.applyDetectedClientLanguage('ja-JP', { source: 'host' });
    assert.equal(store4.config.uiLanguage, 'ru');
    assert.equal(store4.config.uiLanguageSource, 'user');
    assert.equal(store4.config.lastClientLocale, 'ja-jp');
    // Unchanged client locale keeps manual 'ru'
    await store4.applyDetectedClientLanguage('ja_JP.UTF-8', { source: 'host' });
    assert.equal(store4.config.uiLanguage, 'ru');
    assert.equal(store4.config.uiLanguageSource, 'user');
    // Actual client locale change syncs to new language (or 'en' if unsupported)
    await store4.applyDetectedClientLanguage('zh-CN', { source: 'host' });
    assert.equal(store4.config.uiLanguage, 'zh');
    assert.equal(store4.config.uiLanguageSource, 'auto');
    assert.equal(store4.config.lastClientLocale, 'zh-cn');

    // 5. Legacy config.json (upgraded from v2.0.0 without uiLanguageSource/lastClientLocale) baselines on first host check and syncs on change
    const legacyDir = join(dir, 'legacy-upgrade');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, 'config.json'),
      JSON.stringify({ schemaVersion: 2, uiLanguage: 'zh', providers: {} }, null, 2),
      'utf8',
    );
    const store5 = new SchedulerStore(legacyDir);
    await store5.init();
    assert.equal(store5.config.uiLanguage, 'zh');
    assert.equal(store5.config.uiLanguageSource, 'user');
    assert.equal(store5.config.lastClientLocale, '');
    await store5.applyDetectedClientLanguage('en-US', { source: 'host' });
    assert.equal(store5.config.uiLanguage, 'zh');
    assert.equal(store5.config.uiLanguageSource, 'user');
    assert.equal(store5.config.lastClientLocale, 'en-us');
    // Subsequent client locale change syncs to unsupported -> 'en'
    await store5.applyDetectedClientLanguage('es-ES', { source: 'host' });
    assert.equal(store5.config.uiLanguage, 'en');
    assert.equal(store5.config.uiLanguageSource, 'auto');
    assert.equal(store5.config.lastClientLocale, 'es-es');

    // 6. Backup validation accepts valid/omitted uiLanguageSource & lastClientLocale and rejects invalid values
    const badSourceBackup = store4.exportSafeConfig('2.0.0');
    badSourceBackup.config.uiLanguageSource = 'bogus';
    await assert.rejects(
      () => store4.importSafeConfig(badSourceBackup, { currentPluginVersion: '2.0.0' }),
      { message: '配置参数错误' },
    );

    const badLocaleBackup = store4.exportSafeConfig('2.0.0');
    badLocaleBackup.config.lastClientLocale = 'invalid locale!!!';
    await assert.rejects(
      () => store4.importSafeConfig(badLocaleBackup, { currentPluginVersion: '2.0.0' }),
      { message: '配置参数错误' },
    );

    const legacyBackup = store4.exportSafeConfig('2.0.0');
    assert.equal('uiLanguage' in legacyBackup.config, false);
    assert.equal('uiLanguageSource' in legacyBackup.config, false);
    assert.equal('lastClientLocale' in legacyBackup.config, false);
    legacyBackup.config.lastClientLocale = 'ja-JP';
    legacyBackup.config.uiLanguage = 'la';
    await store4.importSafeConfig(legacyBackup, { currentPluginVersion: '2.0.0' });
    assert.equal(store4.config.uiLanguage, 'zh');
    assert.equal(store4.config.uiLanguageSource, 'auto');
    assert.equal(store4.config.lastClientLocale, 'zh-cn');
    await store4.applyDetectedClientLanguage('ko-KR', { source: 'host' });
    assert.equal(store4.config.uiLanguage, 'ko');
    assert.equal(store4.config.uiLanguageSource, 'auto');
    assert.equal(store4.config.lastClientLocale, 'ko-kr');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
