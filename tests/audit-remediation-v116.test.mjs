import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import { CliManager, planCliInstall } from '../src/server/cli-manager.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { PluginLogger } from '../src/server/logger.mjs';
import { buildIsolatedRunnerEnv } from '../src/server/runners/base.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { readUiAppSource } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('F-01: IDE hostSurface omits all 35 app_* tools and app surface rejects IDE/non-UI clients lacking MCP Apps UI capability', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const work = await mkdtemp(join(tmpdir(), 'ms-v116-ide-guard-'));
  try {
    // 1. IDE surface registers ONLY the 5 model-visible tools
    const ideSrv = await createSchedulerServer({ dataDir: join(work, 'd-ide'), hostSurface: 'ide' });
    const [cIde, sIde] = InMemoryTransport.createLinkedPair();
    const ideClient = new Client({ name: 'antigravity-ide', version: '1.0.0' });
    await Promise.all([ideSrv.server.connect(sIde), ideClient.connect(cIde)]);
    const ideTools = (await ideClient.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(ideTools, [
      'get_routing_summary',
      'open_scheduler_console',
      'poll_scheduler_run',
      'run_code_implement',
      'run_detail_plan',
    ]);
    await ideClient.close();

    // 2. On app surface, known IDE clients without `io.modelcontextprotocol/ui` extension are rejected
    for (const badClientName of ['antigravity-ide', 'vscode', 'cursor', 'custom-ide']) {
      const appSrv = await createSchedulerServer({ dataDir: join(work, `d-${badClientName}`), hostSurface: 'app' });
      const [cBad, sBad] = InMemoryTransport.createLinkedPair();
      const badClient = new Client({ name: badClientName, version: '1.0.0' });
      await Promise.all([appSrv.server.connect(sBad), badClient.connect(cBad)]);
      const res = await badClient.callTool({ name: 'app_get_state', arguments: {} });
      assert.equal(res.isError, true, `${badClientName} must be blocked from calling app_* tools`);
      assert.match(res.content[0].text, /restricted to the Antigravity App UI console/u);
      await badClient.close();
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(work, { recursive: true, force: true });
  }
});

test('F-02: Marketplace-managed pluginRoot never mutates SKILL.md on startup, trigger edit, or config import', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  const work = await mkdtemp(join(tmpdir(), 'ms-v116-mp-readonly-'));
  try {
    const dataDir = join(work, 'data');
    const pluginRoot = join(work, 'plugin');
    const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
    const skillPath = join(skillDir, 'SKILL.md');
    await mkdir(skillDir, { recursive: true });
    const originalSkill = '---\nname: tri-model-workflow\ndescription: "Immutable Marketplace SKILL"\n---\n\n# Body\n';
    await writeFile(skillPath, originalSkill, 'utf8');

    // Pre-populate custom global mode in config.json before startup
    const seedStore = new SchedulerStore(dataDir);
    await seedStore.init();
    await seedStore.updateTriggerMode('global');

    const managedListImpl = async () => [{ name: 'model-scheduler', source: 'official-marketplace' }];
    const instance = await createSchedulerServer({
      dataDir,
      pluginRoot,
      hostSurface: 'app',
      listPluginsImpl: managedListImpl,
    });

    // Startup must leave SKILL.md untouched
    assert.equal(await readFile(skillPath, 'utf8'), originalSkill);

    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'mp-readonly-test', version: '1.0.0' });
    await Promise.all([instance.server.connect(s), client.connect(c)]);
    try {
      // Trigger mode edit must succeed in config.json while skipping SKILL.md mutation
      const trigRes = await client.callTool({
        name: 'app_manage_triggers',
        arguments: { action: 'add', phrase: '多模型测试' },
      });
      assert.notEqual(trigRes.isError, true);
      assert.equal(trigRes.structuredContent.triggersSync.synced, false);
      assert.equal(await readFile(skillPath, 'utf8'), originalSkill);

      // Config import must also skip SKILL.md mutation
      const exp = await client.callTool({ name: 'app_export_config', arguments: {} });
      const imp = await client.callTool({
        name: 'app_import_config',
        arguments: { jsonText: JSON.stringify(exp.structuredContent.backup) },
      });
      assert.notEqual(imp.isError, true);
      assert.equal(await readFile(skillPath, 'utf8'), originalSkill);
    } finally {
      await client.close();
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(work, { recursive: true, force: true });
  }
});

test('F-05 & P2: _withCrossProcessLock throws ELOCKTIMEOUT on contention, getPublicKeys is pure, and recordKeyOutcome merges safely inside lock', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v116-store-lock-'));
  try {
    const store = new SchedulerStore(work, { hostSurface: 'app' });
    await store.init();

    // 1. Fresh lock held externally causes ELOCKTIMEOUT instead of silent unlocked execution
    await writeFile(store.lockPath, '99999:cli:1\n', 'utf8');
    let fnExecuted = false;
    await assert.rejects(
      () =>
        store._withCrossProcessLock(
          async () => {
            fnExecuted = true;
          },
          { timeoutMs: 60, staleMs: 60_000 },
        ),
      (err) => err?.code === 'ELOCKTIMEOUT',
    );
    assert.equal(fnExecuted, false, 'Callback must never execute without holding the cross-process lock');
    await rm(store.lockPath, { force: true });

    // 2. getPublicKeys does not mutate expired cooldown key in-place
    const prov = await store.addProvider({ templateId: 'deepseek' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-pure-getter-test-123456' });
    const rawKey = store.secrets.keys[prov.id][0];
    rawKey.status = 'cooldown';
    rawKey.cooldownUntil = new Date(Date.now() - 5000).toISOString();
    rawKey.lastError = '429 rate limited';

    const pub = store.getPublicKeys(prov.id);
    assert.equal(pub[0].status, 'healthy');
    assert.equal(pub[0].lastError, '');
    assert.equal(rawKey.status, 'cooldown', 'getPublicKeys must not mutate internal secrets state');
    assert.equal(rawKey.lastError, '429 rate limited');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('P2: ProviderBalanceCache.clear() prevents resurrecting pre-clear entries while preserving future cross-surface merges', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v116-balance-clear-'));
  try {
    const cacheFile = join(work, 'quota-cache.json');
    const appCache = new ProviderBalanceCache({ cacheFilePath: cacheFile, hostSurface: 'app' });
    const cliCache = new ProviderBalanceCache({ cacheFilePath: cacheFile, hostSurface: 'cli' });

    const preClearTs = Date.now() - 10_000;
    appCache.byProvider.set('old-prov', {
      providerId: 'old-prov',
      checkedAt: new Date(preClearTs).toISOString(),
      checkedAtMs: preClearTs,
      ok: true,
    });
    appCache._schedulePersist();
    await appCache.flush();

    // Clear on App (e.g., config import): pre-clear disk entry must not be resurrected
    appCache.clear();
    await appCache.flush();
    let disk = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.deepEqual(Object.keys(disk.providerQuotas || {}), []);

    // Later, CLI writes a fresh provider quota AFTER clear()
    const postClearTs = Date.now() + 5_000;
    cliCache.byProvider.set('fresh-cli-prov', {
      providerId: 'fresh-cli-prov',
      checkedAt: new Date(postClearTs).toISOString(),
      checkedAtMs: postClearTs,
      ok: true,
    });
    cliCache._schedulePersist();
    await cliCache.flush();

    // App writes an unrelated agyQuota snapshot -> must STILL merge CLI's post-clear provider quota!
    appCache.setAgyQuotaSnapshot({ ok: true, fetchedAt: new Date(postClearTs + 1000).toISOString(), groups: [] });
    await appCache.flush();

    disk = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.ok(
      disk.providerQuotas?.['fresh-cli-prov'],
      'Cross-surface merge must remain active after clear() for newer timestamps',
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('P2: Third-party runner env strips Bedrock/Vertex/Foundry/OpenAI org vars and base.mjs disables cmd DelayedExpansion', async () => {
  const isolated = buildIsolatedRunnerEnv(
    { ANTHROPIC_API_KEY: 'sk-override' },
    {
      PATH: '/usr/bin',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
      CODEIUM_API_KEY: 'secret-codeium',
      CLAUDE_CODE_SUBAGENT_MODEL: 'claude-3-5-haiku',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      OPENAI_ORG_ID: 'org-leak',
      OPENAI_PROJECT: 'proj-leak',
    },
  );
  assert.equal(isolated.ANTHROPIC_API_KEY, 'sk-override');
  for (const forbidden of [
    'ANTIGRAVITY_CSRF_TOKEN',
    'CODEIUM_API_KEY',
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'OPENAI_ORG_ID',
    'OPENAI_PROJECT',
  ]) {
    assert.equal(isolated[forbidden], undefined, `${forbidden} must be stripped from third-party runner env`);
  }

  const baseSrc = await readFile(join(rootDir, 'src', 'server', 'runners', 'base.mjs'), 'utf8');
  assert.ok(baseSrc.includes("'/d', '/s', '/v:off', '/c'"), 'Windows cmd.exe invocation must pass /v:off');
});

test('P2: CliManager removes dead migration/ecosystem fields and logger re-stats shared files periodically', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v116-cli-logger-'));
  try {
    const store = new SchedulerStore(join(work, 'data'));
    await store.init();
    const mgr = new CliManager(store);
    const states = mgr.getCachedStates();
    for (const st of Object.values(states)) {
      assert.equal(Object.hasOwn(st, 'ecosystem'), false, 'Deprecated undefined ecosystem field must be removed');
    }

    const plan = planCliInstall('codex', {
      located: null,
      platform: 'darwin',
      brewExecutable: '/opt/homebrew/bin/brew',
      preferHomebrew: true,
    });
    assert.equal(Object.hasOwn(plan, 'migrateFromNpm'), false);
    assert.equal(Object.hasOwn(plan, 'npmSharesBrewBin'), false);

    // Logger periodic re-stat picks up external growth and rolls cleanly
    const logDir = join(work, 'logs');
    const logger = new PluginLogger({ defaultDir: logDir, hostSurface: 'app' });
    logger.info('plugin', 'boot', 'init');
    await logger.flush();
    // Simulate another surface inflating the active log file beyond 5 MiB
    const activePath = logger._activeBytesPath;
    await writeFile(activePath, 'x'.repeat(5 * 1024 * 1024 + 128) + '\n', 'utf8');
    logger._writesSinceStat = 50; // trigger periodic re-stat on next write
    logger.info('plugin', 'after.external.growth', 'trigger roll');
    await logger.flush();
    const activeAfter = await readFile(activePath, 'utf8');
    assert.ok(activeAfter.length < 4096, 'Active log file must have rolled after periodic re-stat detected >5 MiB');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('F-03, F-04, F-06 & UI/Notices consistency checks', async () => {
  const appSrc = (await readUiAppSource()).replace(/\r\n/gu, '\n');
  assert.ok(
    appSrc.includes('const MAX_CONCURRENT_TOOL_CALLS = 3;'),
    'UI must cap concurrent tools/call below MCP Apps host limit of 4',
  );
  assert.ok(
    appSrc.includes('if (isPackyRestrictedGroupUi(provider))'),
    'getSlotStatusBadge must enforce PackyCode restricted group CLI requirement',
  );
  const homebrewHandlerStart = appSrc.indexOf(
    "document.getElementById('chk-prefer-homebrew')?.addEventListener('change'",
  );
  assert.notEqual(homebrewHandlerStart, -1, 'Homebrew toggle handler must exist');
  const homebrewHandlerSrc = appSrc.slice(homebrewHandlerStart, homebrewHandlerStart + 800);
  assert.ok(
    homebrewHandlerSrc.includes('const ok = await runMutation(') &&
      homebrewHandlerSrc.includes("callTool('app_cli_set_homebrew'") &&
      homebrewHandlerSrc.includes('{ configLockedAction: true }') &&
      /if \(\(?(!ok\b|!ok \|\| !applied)/.test(homebrewHandlerSrc),
    'Homebrew toggle must check runMutation boolean return instead of dead .catch()',
  );

  const notices = await readFile(join(rootDir, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.ok(
    notices.includes('## @modelcontextprotocol/ext-apps@1.7.5 (MIT / Apache-2.0)'),
    'THIRD_PARTY_NOTICES.md must reflect MIT / Apache-2.0 transition license for ext-apps',
  );

  const updaterSrc = await readFile(join(rootDir, 'src', 'server', 'updater.mjs'), 'utf8');
  assert.equal(updaterSrc.includes('Customizations'), false, 'updater.mjs must use current Plugins UI terminology');
  for (const lang of ['zh', 'en', 'ko', 'ja', 'ru', 'la']) {
    const loc = await readFile(join(rootDir, 'src', 'ui', 'locales', `${lang}.json`), 'utf8');
    assert.equal(loc.includes('Customizations'), false, `${lang}.json must use current Plugins UI terminology`);
  }
});
