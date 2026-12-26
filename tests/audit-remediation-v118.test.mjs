import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { collectVersionManagerNodeBins, isNodeInShellPath } from '../src/server/cli-manager.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { createSchedulerServer, PLUGIN_VERSION } from '../src/server/index.mjs';
import { resolveRuntimeRunner } from '../src/server/router.mjs';
import { readAgyCliSettings, runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { buildAgyIsolatedEnv, buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import {
  detectInstallChannel,
  detectInstallChannelSync,
  isPluginRootWritable,
} from '../src/server/updater.mjs';
import { formatFailureKindI18n } from '../src/ui/i18n.js';
import { readUiAppSource } from './helpers/ui-source.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('buildAgyIsolatedEnv vs buildIsolatedRunnerEnv isolate host IPC and third-party keys properly', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-123',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    ANTIGRAVITY_PROJECT_ID: 'proj-1',
    ANTIGRAVITY_SOURCE_METADATA: '{}',
    ANTIGRAVITY_USER_FLAG: 'keep-for-agy',
    CODEIUM_API_KEY: 'codeium-secret',
    OPENAI_API_KEY: 'sk-openai-123',
    GEMINI_API_KEY: 'gm-key-456',
  };

  const thirdParty = buildIsolatedRunnerEnv({}, baseEnv);
  assert.equal(thirdParty.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(thirdParty.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(thirdParty.ANTIGRAVITY_USER_FLAG, undefined);
  assert.equal(thirdParty.CODEIUM_API_KEY, undefined);
  assert.equal(thirdParty.OPENAI_API_KEY, undefined);
  assert.equal(thirdParty.GEMINI_API_KEY, undefined);
  assert.equal(thirdParty.PATH, '/usr/bin');

  const agyEnv = buildAgyIsolatedEnv({ MODEL_SCHEDULER_DEPTH: '1' }, baseEnv);
  assert.equal(agyEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
  assert.equal(agyEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(agyEnv.ANTIGRAVITY_LS_ADDRESS, undefined);
  assert.equal(agyEnv.ANTIGRAVITY_PROJECT_ID, undefined);
  assert.equal(agyEnv.ANTIGRAVITY_SOURCE_METADATA, undefined);
  assert.equal(agyEnv.CODEIUM_API_KEY, undefined);
  assert.equal(agyEnv.OPENAI_API_KEY, undefined);
  assert.equal(agyEnv.ANTIGRAVITY_USER_FLAG, 'keep-for-agy');
  assert.equal(agyEnv.MODEL_SCHEDULER_NO_SKILL_SYNC, '1');
  assert.equal(agyEnv.MODEL_SCHEDULER_DEPTH, '1');
  assert.equal(agyEnv.PATH, '/usr/bin');
});

test('readAgyCliSettings detects modelProvider gemini, useG1Credits, GEMINI_API_KEY alone stays account, AGY_ADC_AUTH=1 -> adc', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ms-agy-settings-'));
  try {
    const cfgDir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, 'settings.json');

    // GEMINI_API_KEY alone without modelProvider stays 'account'
    await writeFile(cfgPath, JSON.stringify({ useG1Credits: true }), 'utf8');
    const apiKeyOnly = readAgyCliSettings(home, { GEMINI_API_KEY: 'gm-test-key' });
    assert.equal(apiKeyOnly.authMode, 'account');
    assert.equal(apiKeyOnly.useG1Credits, true);
    assert.equal(apiKeyOnly.hasGeminiApiKeyEnv, true);

    // modelProvider: 'gemini' -> 'gemini_api_key'
    await writeFile(cfgPath, JSON.stringify({ modelProvider: 'gemini', useG1Credits: false }), 'utf8');
    const geminiProv = readAgyCliSettings(home, {});
    assert.equal(geminiProv.authMode, 'gemini_api_key');
    assert.equal(geminiProv.modelProvider, 'gemini');
    assert.equal(geminiProv.useG1Credits, false);

    // AGY_ADC_AUTH=1 -> 'adc'
    await writeFile(cfgPath, JSON.stringify({}), 'utf8');
    const adc = readAgyCliSettings(home, { AGY_ADC_AUTH: '1' });
    assert.equal(adc.authMode, 'adc');
    assert.equal(adc.hasAdcAuth, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('runAgyTask Stage 3 supports accept-edits direct and auto->accept-edits retry (drops --sandbox on sandbox err, keeps on perm err)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-agy-stage3-'));
  try {
    const isWin = process.platform === 'win32';
    const logFile = join(root, 'invocations.jsonl');
    const countFile = join(root, 'count.txt');
    const driverJs = join(root, 'fake-agy-driver.cjs');
    const fakeBin = join(root, isWin ? 'fake-agy.cmd' : 'fake-agy');

    await writeFile(
      driverJs,
      `
const fs = require('node:fs');
const logFile = process.env.FAKE_AGY_LOG;
const countFile = process.env.FAKE_AGY_COUNT;
const scenario = process.env.FAKE_AGY_SCENARIO;
const args = process.argv.slice(2);
let count = 0;
try { count = Number(fs.readFileSync(countFile, 'utf8')); } catch {}
count++;
fs.writeFileSync(countFile, String(count), 'utf8');
fs.appendFileSync(logFile, JSON.stringify(args) + '\\n', 'utf8');

if (scenario === 'sandbox' && count === 1) {
  console.error('sandbox unavailable: bubblewrap failed');
  process.exit(1);
}
if (scenario === 'perm' && count === 1) {
  console.error('a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied');
  process.exit(1);
}
console.log(JSON.stringify({ status: 'SUCCESS', response: 'ok:' + scenario + ':' + count }));
`,
      'utf8',
    );
    if (isWin) {
      await writeFile(fakeBin, `@echo off\r\n"${process.execPath}" "${driverJs}" %*\r\n`, 'utf8');
    } else {
      await writeFile(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${driverJs}" "$@"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      });
    }

    const runScenario = async (scenario, agyExecMode) => {
      await rm(logFile, { force: true });
      await rm(countFile, { force: true });
      const prev = {
        FAKE_AGY_LOG: process.env.FAKE_AGY_LOG,
        FAKE_AGY_COUNT: process.env.FAKE_AGY_COUNT,
        FAKE_AGY_SCENARIO: process.env.FAKE_AGY_SCENARIO,
      };
      process.env.FAKE_AGY_LOG = logFile;
      process.env.FAKE_AGY_COUNT = countFile;
      process.env.FAKE_AGY_SCENARIO = scenario;
      try {
        const res = await runAgyTask({
          executable: fakeBin,
          prompt: 'Apply change',
          model: 'Gemini 4 Neon (High)',
          workspacePath: root,
          dataDir: root,
          stage: 'implement',
          timeoutSec: 30,
          agyExecMode,
        });
        const lines = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
        return { res, calls: lines };
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };

    // 1. Direct accept-edits (single call, no --sandbox)
    const direct = await runScenario('direct', 'accept-edits');
    assert.equal(direct.res.ok, true);
    assert.equal(direct.calls.length, 1);
    assert.equal(direct.calls[0][direct.calls[0].indexOf('--mode') + 1], 'accept-edits');
    assert.equal(direct.calls[0].includes('--sandbox'), false);

    // 2. auto -> sandbox err -> retries accept-edits WITHOUT --sandbox
    const sandboxRetry = await runScenario('sandbox', 'auto');
    assert.equal(sandboxRetry.res.ok, true);
    assert.equal(sandboxRetry.calls.length, 2);
    assert.equal(sandboxRetry.calls[0][sandboxRetry.calls[0].indexOf('--mode') + 1], 'auto');
    assert.equal(sandboxRetry.calls[0].includes('--sandbox'), true);
    assert.equal(sandboxRetry.calls[1][sandboxRetry.calls[1].indexOf('--mode') + 1], 'accept-edits');
    assert.equal(sandboxRetry.calls[1].includes('--sandbox'), false);

    // 3. auto -> permission err -> retries accept-edits KEEPING --sandbox
    const permRetry = await runScenario('perm', 'auto');
    assert.equal(permRetry.res.ok, true);
    assert.equal(permRetry.calls.length, 2);
    assert.equal(permRetry.calls[0][permRetry.calls[0].indexOf('--mode') + 1], 'auto');
    assert.equal(permRetry.calls[0].includes('--sandbox'), true);
    assert.equal(permRetry.calls[1][permRetry.calls[1].indexOf('--mode') + 1], 'accept-edits');
    assert.equal(permRetry.calls[1].includes('--sandbox'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('detectInstallChannelSync / detectInstallChannel handle .marketplace-managed marker, readonly 0o555 root, and Linux case-sensitive comparison', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-channel-v118-'));
  try {
    // 1. .marketplace-managed marker
    const markedDir = join(root, 'marked-plugin');
    await mkdir(markedDir, { recursive: true });
    await writeFile(join(markedDir, '.marketplace-managed'), 'antigravity-plugins-official\n', 'utf8');
    const markedSync = detectInstallChannelSync({ pluginRoot: markedDir, env: {} });
    assert.equal(markedSync.managed, true);
    assert.equal(markedSync.mode, 'marketplace');
    assert.equal(markedSync.source, 'antigravity-plugins-official');
    assert.equal(markedSync.resolvedVia, 'marker');

    const markedAsync = await detectInstallChannel({ pluginRoot: markedDir, env: {}, cliManager: null });
    assert.equal(markedAsync.managed, true);
    assert.equal(markedAsync.source, 'antigravity-plugins-official');

    // 2. Linux case-sensitive comparison via agy plugin list --json
    const lowerDir = join(root, 'CaseTest');
    const upperDir = join(root, 'casetest');
    await mkdir(lowerDir, { recursive: true });
    await mkdir(upperDir, { recursive: true });
    const fakeCliManager = {
      async resolveExecutable(id) {
        return id === 'agy' ? { executable: '/fake/agy' } : null;
      },
    };
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (origPlatform && process.platform === 'linux') {
      // On Linux, /CaseTest !== /casetest
      const ch = await detectInstallChannel({
        pluginRoot: lowerDir,
        env: {},
        cliManager: fakeCliManager,
        listPluginsImpl: async () => [
          { name: 'model-scheduler', path: upperDir, source: 'antigravity-plugins-partners' },
        ],
      });
      assert.equal(ch.managed, false);
    } else {
      // On darwin/win32, verify exact path match works through listPluginsImpl
      const ch = await detectInstallChannel({
        pluginRoot: lowerDir,
        env: {},
        cliManager: fakeCliManager,
        listPluginsImpl: async () => [
          { name: 'model-scheduler', path: lowerDir, source: 'antigravity-plugins-partners' },
        ],
      });
      assert.equal(ch.managed, true);
      assert.equal(ch.source, 'antigravity-plugins-partners');
    }

    // 3. Readonly 0o555 root without marker stays standalone
    const roDir = join(root, 'readonly-standalone');
    await mkdir(roDir, { recursive: true });
    await chmod(roDir, 0o555);
    try {
      const roCh = detectInstallChannelSync({ pluginRoot: roDir, env: {} });
      assert.equal(roCh.managed, false);
      assert.equal(roCh.mode, 'standalone');
    } finally {
      await chmod(roDir, 0o755);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('formatFailureKindI18n formats unknown failure kind in zh and en', () => {
  assert.equal(formatFailureKindI18n('zh', 'unknown'), '未知错误');
  assert.equal(formatFailureKindI18n('en', 'unknown'), 'Unknown error');
});

test('updater isPluginRootWritable & detectInstallChannel preserve env/marker on readonly roots and detect standalone readonly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-updater-ro-'));
  try {
    // 1. POSIX accessImpl checks
    assert.equal(
      await isPluginRootWritable(root, {
        platform: 'linux',
        accessImpl: async () => {},
      }),
      true,
    );
    assert.equal(
      await isPluginRootWritable(root, {
        platform: 'linux',
        accessImpl: async () => {
          const e = new Error('read-only');
          e.code = 'EROFS';
          throw e;
        },
      }),
      false,
    );
    assert.equal(
      await isPluginRootWritable(root, {
        platform: 'linux',
        accessImpl: async () => {
          const e = new Error('other');
          e.code = 'EINVAL';
          throw e;
        },
      }),
      true,
    );

    // 2. win32 atomic probe create + close + unlink cleanup
    let probedPath = '';
    let closed = false;
    let unlinkedPath = '';
    const winOk = await isPluginRootWritable(root, {
      platform: 'win32',
      openImpl: async (p, flag, mode) => {
        probedPath = p;
        assert.equal(flag, 'wx');
        assert.equal(mode, 0o600);
        return {
          close: async () => {
            closed = true;
          },
        };
      },
      unlinkImpl: async (p) => {
        unlinkedPath = p;
      },
    });
    assert.equal(winOk, true);
    assert.ok(probedPath.includes('.ms-write-probe-'));
    assert.equal(closed, true);
    assert.equal(unlinkedPath, probedPath);

    let unlinkCalledOnFail = false;
    const winDeny = await isPluginRootWritable(root, {
      platform: 'win32',
      openImpl: async () => {
        const e = new Error('access denied');
        e.code = 'EACCES';
        throw e;
      },
      unlinkImpl: async () => {
        unlinkCalledOnFail = true;
      },
    });
    assert.equal(winDeny, false);
    assert.equal(unlinkCalledOnFail, false);

    // 3. detectInstallChannel preserves env & marker on readonly roots
    const markedDir = join(root, 'marked');
    await mkdir(markedDir, { recursive: true });
    await writeFile(join(markedDir, '.marketplace-managed'), 'antigravity-plugins-partners\n', 'utf8');
    const markerRes = await detectInstallChannel({
      pluginRoot: markedDir,
      env: {},
      isWritableImpl: async () => false,
    });
    assert.equal(markerRes.managed, true);
    assert.equal(markerRes.mode, 'marketplace');
    assert.equal(markerRes.resolvedVia, 'marker');

    const envStandaloneDir = join(root, 'env-standalone');
    await mkdir(envStandaloneDir, { recursive: true });
    const envRes = await detectInstallChannel({
      pluginRoot: envStandaloneDir,
      env: { MODEL_SCHEDULER_MANAGED_BY: 'standalone' },
      isWritableImpl: async () => false,
    });
    assert.equal(envRes.managed, false);
    assert.equal(envRes.mode, 'standalone');
    assert.equal(envRes.resolvedVia, 'env');

    // 4. standalone on readonly root (with or without plugin list entry) -> readonly
    const plainRoDir = join(root, 'plain-ro');
    await mkdir(plainRoDir, { recursive: true });
    const roNoListRes = await detectInstallChannel({
      pluginRoot: plainRoDir,
      env: {},
      isWritableImpl: async () => false,
    });
    assert.equal(roNoListRes.managed, true);
    assert.equal(roNoListRes.mode, 'readonly');
    assert.equal(roNoListRes.source, 'readonly-plugin-root');
    assert.equal(roNoListRes.resolvedVia, 'readonly-root');
    const roRes = await detectInstallChannel({
      pluginRoot: plainRoDir,
      env: {},
      listPluginsImpl: async () => [
        { name: 'model-scheduler', path: plainRoDir, source: 'local', version: '1.1.7' },
      ],
      isWritableImpl: async () => false,
    });
    assert.equal(roRes.managed, true);
    assert.equal(roRes.mode, 'readonly');
    assert.equal(roRes.source, 'readonly-plugin-root');
    assert.equal(roRes.installedVersion, '1.1.7');
    assert.equal(roRes.resolvedVia, 'readonly-root');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('server index skips SKILL.md mutation when channel unresolved, reloads store before tool calls, and standardizes branding', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  const work = await mkdtemp(join(tmpdir(), 'ms-server-v118-'));
  const dataDir = join(work, 'data');
  const pluginRoot = join(work, 'plugin');
  const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
  const skillPath = join(skillDir, 'SKILL.md');
  await mkdir(skillDir, { recursive: true });
  const initialSkill = '---\nname: tri-model-workflow\ndescription: "Model Scheduler workflow."\n---\nBody\n';
  await writeFile(skillPath, initialSkill, 'utf8');

  // Pre-seed a custom trigger so passive startup sync runs and must also skip on unresolved channel.
  const seedStore = new SchedulerStore(dataDir, { hostSurface: 'app' });
  await seedStore.init();
  await seedStore.addTrigger('Startup Trigger');

  let releaseHang;
  const hangPromise = new Promise((resolveHang) => {
    releaseHang = resolveHang;
  });
  let listPluginsCalls = 0;
  const { server, store } = await createSchedulerServer({
    dataDir,
    pluginRoot,
    hostSurface: 'app',
    listPluginsImpl: async () => {
      listPluginsCalls++;
      await hangPromise;
      return null;
    },
  });
  assert.ok(listPluginsCalls >= 1, 'startup should attempt install-channel resolution');
  assert.equal(await readFile(skillPath, 'utf8'), initialSkill, 'slow unresolved channel must not mutate SKILL.md on startup');

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'audit-test', version: '1.0.0' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Standardized resource title & get_routing_summary text
    const resList = await client.listResources();
    const uiRes = resList.resources.find((r) => r.uri === 'ui://model-scheduler/app.html');
    assert.equal(uiRes?.title, 'Model Scheduler Console');

    const summaryRes = await client.callTool({ name: 'get_routing_summary', arguments: {} });
    const summaryText = summaryRes.content?.[0]?.text || '';
    assert.ok(summaryText.includes(`Model Scheduler v${PLUGIN_VERSION}`), `unexpected summary: ${summaryText}`);
    assert.equal(summaryText.includes('Model_Scheduler v'), false);

    // 2. Slow/unresolved listPluginsImpl (>400ms) skips SKILL.md mutation and sets skippedUnresolved
    const trigRes = await client.callTool({
      name: 'app_manage_triggers',
      arguments: { action: 'add', phrase: 'Alpha Trigger' },
    });
    const trigData = trigRes.structuredContent;
    assert.equal(trigData?.triggersSync?.synced, false);
    assert.equal(trigData?.triggersSync?.skippedUnresolved, true);
    assert.equal(await readFile(skillPath, 'utf8'), initialSkill);

    // 3. External disk edits are reloaded before app_fetch_models / app_test_key / app_refresh_provider_quotas
    const cfgPath = join(dataDir, 'config.json');
    const secPath = join(dataDir, 'secrets.json');
    const cfgDisk = JSON.parse(await readFile(cfgPath, 'utf8'));
    cfgDisk.providers['ext-reload'] = {
      id: 'ext-reload',
      name: 'External Reload Provider',
      templateId: 'custom',
      kind: 'payg',
      cli: 'auto',
      wireApi: 'chat',
      defaultBaseUrl: 'https://example.invalid/v1',
      baseUrl: '',
      defaultModel: 'ext-model',
      enabled: true,
      timeoutSec: 30,
    };
    await writeFile(cfgPath, JSON.stringify(cfgDisk, null, 2), 'utf8');
    await writeFile(
      secPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          keys: {
            'ext-reload': [
              {
                id: 'key-ext1',
                label: 'Ext Key',
                secret: 'sk-ext-test-placeholder-0001',
                enabled: true,
                status: 'unknown',
              },
            ],
          },
          roundRobinCursor: {},
          balanceCredentials: {},
        },
        null,
        2,
      ),
      'utf8',
    );
    assert.equal(store.config.providers['ext-reload'], undefined);

    const quotaRes = await client.callTool({
      name: 'app_refresh_provider_quotas',
      arguments: { providerId: 'ext-reload', forceRefresh: false },
    });
    assert.equal(quotaRes.isError, undefined);
    assert.ok(store.config.providers['ext-reload']);

    // Mutate provider again on disk for app_fetch_models & app_test_key reload check
    cfgDisk.providers['ext-reload-2'] = {
      ...cfgDisk.providers['ext-reload'],
      id: 'ext-reload-2',
      name: 'External Reload Two',
    };
    await writeFile(cfgPath, JSON.stringify(cfgDisk, null, 2), 'utf8');
    const fetchModelsRes = await client.callTool({
      name: 'app_fetch_models',
      arguments: { providerId: 'ext-reload-2' },
    });
    assert.ok(fetchModelsRes.structuredContent !== undefined || fetchModelsRes.content?.length > 0);
    assert.ok(store.config.providers['ext-reload-2']);

    cfgDisk.providers['ext-reload-3'] = {
      ...cfgDisk.providers['ext-reload'],
      id: 'ext-reload-3',
      name: 'External Reload Three',
    };
    await writeFile(cfgPath, JSON.stringify(cfgDisk, null, 2), 'utf8');
    const testKeyRes = await client.callTool({
      name: 'app_test_key',
      arguments: { providerId: 'ext-reload-3', keyId: 'missing-key' },
    });
    assert.equal(testKeyRes.isError, true);
    assert.ok(store.config.providers['ext-reload-3']);
  } finally {
    releaseHang();
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await store.flushWrites();
    await rm(work, { recursive: true, force: true });
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
  }
});

test('SchedulerStore concurrent two-instance locked RMW prevents lost updates/deadlocks and tracks _syncMetaFp', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-rmw-'));
  try {
    const s1 = new SchedulerStore(dir, { hostSurface: 'app' });
    const s2 = new SchedulerStore(dir, { hostSurface: 'cli' });
    await s1.init();
    await s2.init();
    assert.ok(s1._syncMetaFp.length > 0);
    assert.equal(s1._syncMetaFp, await s1._statFingerprint(join(dir, 'sync-meta.json')));

    // Concurrent config mutations (addTrigger + updateRouting)
    await Promise.all([
      s1.addTrigger('Trigger One'),
      s2.addTrigger('Trigger Two'),
      s1.updateRouting(undefined, { maxProviderSwitches: 2 }),
      s2.updateRouting(undefined, { agyReservePercent: 12 }),
    ]);

    // Concurrent addProvider & deleteProvider & balance credentials & keys
    const p1 = await s1.addProvider({ name: 'Pool One', baseUrl: 'https://api.example.invalid/v1', wireApi: 'chat' });
    const p2 = await s2.addProvider({ name: 'Pool Two', baseUrl: 'https://api.example.invalid/v1', wireApi: 'chat' });
    await Promise.all([
      s1.setBalanceCredentials(p1.id, { systemAccessToken: 'tok-abc-123456', userId: 'u1', consoleUrl: 'https://console.example.invalid' }),
      s2.addKey(p1.id, { label: 'K1', secret: 'sk-pool1-key-00001' }),
      s1.addKey(p1.id, { label: 'K2', secret: 'sk-pool1-key-00002' }),
      s2.addKey(p2.id, { label: 'Temp', secret: 'sk-pool2-key-00001' }),
    ]);

    await Promise.all([
      s1.clearBalanceCredentials(p1.id),
      s2.deleteProvider(p2.id),
    ]);

    const verifier = new SchedulerStore(dir, { hostSurface: 'ide' });
    await verifier.init();
    const phrases = verifier.config.triggers.map((t) => t.phrase);
    assert.ok(phrases.includes('Trigger One'));
    assert.ok(phrases.includes('Trigger Two'));
    assert.equal(verifier.config.failover.maxProviderSwitches, 2);
    assert.equal(verifier.config.failover.agyReservePercent, 12);
    assert.ok(verifier.config.providers[p1.id]);
    assert.equal(verifier.config.providers[p2.id], undefined);
    assert.equal(verifier.getPublicBalanceAuth()[p1.id]?.hasToken, false);
    assert.equal(verifier.getPublicKeys(p1.id).length, 2);

    // Reorder keys concurrently without losing keys
    const [kA, kB] = verifier.getPublicKeys(p1.id);
    await s1.reorderKeys(p1.id, [kB.id, kA.id]);
    await verifier.reloadIfChanged();
    assert.equal(verifier.getPublicKeys(p1.id)[0].id, kB.id);

    // _syncMetaFp updated on writes and skip-read verified when fingerprint is unchanged
    const metaPath = join(dir, 'sync-meta.json');
    assert.ok(s1._syncMetaFp.length > 0);
    assert.equal(s1._syncMetaFp, await s1._statFingerprint(metaPath));
    const originalMeta = JSON.parse(await readFile(metaPath, 'utf8'));
    assert.ok(originalMeta.secrets && typeof originalMeta.secrets.updatedBy === 'string');
    const oldBy = originalMeta.secrets.updatedBy;
    assert.equal(oldBy.length, 3);
    const altBy = oldBy === 'zzz' ? 'yyy' : 'zzz';
    const altMetaRaw =
      JSON.stringify(
        { ...originalMeta, secrets: { ...originalMeta.secrets, updatedBy: altBy } },
        null,
        2,
      ) + '\n';
    await writeFile(metaPath, altMetaRaw, 'utf8');
    s1._syncMetaFp = await s1._statFingerprint(metaPath);
    await s1.updatePreferHomebrew(true);
    const metaAfterSkip = JSON.parse(await readFile(metaPath, 'utf8'));
    assert.equal(metaAfterSkip.config.updatedBy, 'app');
    assert.equal(
      metaAfterSkip.secrets.updatedBy,
      oldBy,
      'unchanged sync-meta fingerprint must reuse in-memory provenance without reading disk',
    );
    assert.ok(s1._syncMetaFp.length > 0);
    assert.equal(s1._syncMetaFp, await s1._statFingerprint(metaPath));

    // A changed sync-meta fingerprint reads disk provenance as the merge base
    const altBy2 = oldBy === 'xxx' ? 'yyy' : 'xxx';
    const altMetaRaw2 =
      JSON.stringify(
        { ...metaAfterSkip, secrets: { ...metaAfterSkip.secrets, updatedBy: altBy2 } },
        null,
        2,
      ) + '\n\n';
    await writeFile(metaPath, altMetaRaw2, 'utf8');
    assert.notEqual(await s1._statFingerprint(metaPath), s1._syncMetaFp);
    await s1.updateTriggerMode('global');
    const metaAfterRead = JSON.parse(await readFile(metaPath, 'utf8'));
    assert.equal(metaAfterRead.config.updatedBy, 'app');
    assert.equal(metaAfterRead.secrets.updatedBy, altBy2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router rejects Gemini + explicit CLI, dsh-runner sets 0o700, and http-runner documents 4 wire APIs', async () => {
  const res = await resolveRuntimeRunner({
    provider: { id: 'gem', kind: 'payg', cli: 'auto', wireApi: 'gemini' },
    slot: { runner: 'codex', model: 'gemini-2.5-pro' },
    stage: 'plan',
    cliManager: { resolveExecutable: async () => ({ executable: '/fake/codex' }) },
    hasApiKey: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.runnerId, 'codex');
  assert.ok(res.error.includes('Native Gemini REST protocol'));

  const dshSrc = await readFile(join(REPO_ROOT, 'src', 'server', 'runners', 'dsh-runner.mjs'), 'utf8');
  assert.ok(dshSrc.includes('mkdir(dshScratchBase, { recursive: true, mode: 0o700 })'));

  const httpSrc = await readFile(join(REPO_ROOT, 'src', 'server', 'runners', 'http-runner.mjs'), 'utf8');
  assert.ok(httpSrc.includes('4 standard wire APIs'));
  assert.ok(httpSrc.includes('gemini:'));
});

test('cli-manager supports 30s default vmBins cache, win32 nvm-windows roots, isNodeInShellPath, and diagnostics runtime.nodeInPath', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-v118-'));
  try {
    // 1. Default-env cache returns shallow copy; custom env bypasses cache
    const defA = collectVersionManagerNodeBins();
    const defB = collectVersionManagerNodeBins();
    assert.notEqual(defA, defB);
    assert.deepEqual(defA, defB);

    const customHome = join(root, 'win-home');
    const nvmHome = join(root, 'nvm-win');
    const appData = join(customHome, 'AppData', 'Roaming');
    const ver22 = join(nvmHome, 'v22.12.0');
    const ver20 = join(appData, 'nvm', 'v20.18.0');
    await mkdir(ver22, { recursive: true });
    await mkdir(ver20, { recursive: true });
    const winBins = collectVersionManagerNodeBins({
      env: { NVM_HOME: nvmHome, APPDATA: appData },
      home: customHome,
      platform: 'win32',
    });
    assert.ok(winBins.includes(ver22));
    assert.ok(winBins.includes(ver20));

    // 2. isNodeInShellPath true/false cases
    const binDir = join(root, 'bin');
    const emptyDir = join(root, 'empty');
    await mkdir(binDir, { recursive: true });
    await mkdir(emptyDir, { recursive: true });
    const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    await writeFile(join(binDir, nodeName), '#!/bin/sh\n', { mode: 0o755 });
    if (process.platform !== 'win32') await chmod(join(binDir, nodeName), 0o755);
    assert.equal(isNodeInShellPath({ PATH: binDir, Path: binDir }, process.platform), true);
    assert.equal(isNodeInShellPath({ PATH: emptyDir, Path: emptyDir }, process.platform), false);

    // 3. buildDiagnosticsReport().runtime.nodeInPath is a boolean
    const report = buildDiagnosticsReport({
      config: {},
      publicKeys: {},
      cliStates: {},
      runs: [],
      env: { PATH: emptyDir, Path: emptyDir },
    });
    assert.equal(report.runtime.nodeInPath, false);
    const reportTrue = buildDiagnosticsReport({
      config: {},
      publicKeys: {},
      cliStates: {},
      runs: [],
      env: { PATH: binDir, Path: binDir },
    });
    assert.equal(reportTrue.runtime.nodeInPath, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('detail-planner.md declares inheritMcp and read-only tools allowlist', async () => {
  const md = await readFile(join(REPO_ROOT, 'plugin', 'agents', 'detail-planner.md'), 'utf8');
  assert.ok(/^inheritMcp:\s*true$/mu.test(md));
  assert.ok(/-\s+read_file/u.test(md));
  assert.ok(/-\s+call_mcp_tool/u.test(md));
  assert.ok(/-\s+send_message/u.test(md));
  assert.equal(/-\s+(?:edit_file|write_file|run_command)\b/u.test(md), false);
});

test('src/ui/app.js enforces openLinks gating, no window.open, partial DOM patching, Gemini option disabling, and version anchor', async () => {
  const appSrc = await readUiAppSource();
  assert.ok(appSrc.includes(`new App({ name: 'Model_Scheduler', version: '${PLUGIN_VERSION}' }, {})`));
  assert.equal(/\bwindow\.open\s*\(/u.test(appSrc), false);
  assert.ok(appSrc.includes('openLinks !== false'));
  assert.ok(appSrc.includes('data-active-run-elapsed'));
  assert.ok(appSrc.includes('.log-pre[data-log-pre-id="updater-log"]'));
  assert.ok(appSrc.includes('.log-pre[data-log-pre-id="cli-log-'));
  assert.ok(appSrc.includes('function isRunnerOptionDisabledUi(provider, optValue)'));
  assert.ok(appSrc.includes("if (wire === 'gemini') return optValue !== 'http';"));
  assert.ok(appSrc.includes('opt.disabled = isRunnerOptionDisabledUi(prov, opt.value);'));
});
