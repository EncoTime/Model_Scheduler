import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import {
  CLI_SPECS,
  CliManager,
  fetchPyPiLatestVersion,
  planCliInstall,
  planCliUninstall,
} from '../src/server/cli-manager.mjs';
import {
  ColabQuotaCache,
  fetchColabUsageFromCli,
  parseColabUsageOutput,
} from '../src/server/colab-quota.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { createSchedulerServer, PLUGIN_VERSION } from '../src/server/index.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { t, translateServerMessage } from '../src/ui/i18n.js';
import { readUiAppSource } from './helpers/ui-source.mjs';

test('parseColabUsageOutput parses standard output with banners, active rate, zero rate, and zero balance', () => {
  const normal = parseColabUsageOutput(
    [
      '[colab] Notice: a newer version is available',
      'Current balance: 123.456 compute units',
      'Usage rate: 2.50/hr',
      'Active assignments: 2',
      '',
    ].join('\n'),
  );
  assert.equal(normal.ok, true);
  assert.equal(normal.balance, 123.46);
  assert.equal(normal.rateHourly, 2.5);
  assert.equal(normal.assignmentsCount, 2);
  assert.equal(normal.estimatedHoursRemaining, 49.4);

  const idle = parseColabUsageOutput(
    'Current balance: 50.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n',
  );
  assert.equal(idle.ok, true);
  assert.equal(idle.estimatedHoursRemaining, null);
  assert.equal(idle.assignmentsCount, 0);

  const emptyBal = parseColabUsageOutput(
    'Current balance: 0.00 compute units\nUsage rate: 1.07/hr\nActive assignments: 1\n',
  );
  assert.equal(emptyBal.ok, true);
  assert.equal(emptyBal.estimatedHoursRemaining, 0);
});

test('parseColabUsageOutput classifies auth, keyring, EOF, and malformed outputs', () => {
  const notLogged = parseColabUsageOutput(
    'To authorize colab-cli, visit this URL in any browser:\nEnter the authorization code: ',
    'EOFError: EOF when reading a line',
  );
  assert.equal(notLogged.ok, false);
  assert.equal(notLogged.errorCode, 'not_logged_in');

  const noAdc = parseColabUsageOutput('', 'No valid default credentials found. Run gcloud auth application-default login');
  assert.equal(noAdc.ok, false);
  assert.equal(noAdc.errorCode, 'not_logged_in');

  const expired = parseColabUsageOutput('', 'HTTP 401: invalid_grant token expired');
  assert.equal(expired.ok, false);
  assert.equal(expired.errorCode, 'auth_failed');

  const keyring = parseColabUsageOutput('', "Warning: Keyring 'login' is locked; waiting on unlock prompt");
  assert.equal(keyring.ok, false);
  assert.equal(keyring.errorCode, 'keyring_error');

  for (const headlessErr of [
    'keyring.errors.NoKeyringError: No recommended backend was available.',
    'SecretService: collection locked',
    'dbus.exceptions.DBusException: org.freedesktop.DBus.Error.ServiceUnknown',
  ]) {
    const parsedHeadless = parseColabUsageOutput('', headlessErr);
    assert.equal(parsedHeadless.ok, false);
    assert.equal(parsedHeadless.errorCode, 'keyring_error', `expected keyring_error for: ${headlessErr}`);
  }

  const bad = parseColabUsageOutput('something unexpected', 'err sk-secret1234567890abcdef', {
    secrets: ['sk-secret1234567890abcdef'],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.errorCode, 'query_failed');
  assert.equal(bad.error.includes('sk-secret1234567890abcdef'), false);
});

test('fetchColabUsageFromCli handles missing CLI, --auth adc flag ordering, and immediate EOF stdin', async () => {
  const missing = await fetchColabUsageFromCli({ resolveExecutable: async () => null });
  assert.equal(missing.ok, false);
  assert.equal(missing.errorCode, 'cli_missing');

  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-mock-'));
  try {
    const scriptPath = join(dir, 'colab-mock.mjs');
    await writeFile(
      scriptPath,
      [
        'const args = process.argv.slice(2);',
        'if (args[0] === "--auth" && args[1] === "adc" && args[2] === "usage") {',
        '  console.log("Current balance: 88.50 compute units");',
        '  console.log("Usage rate: 1.50/hr");',
        '  console.log("Active assignments: 1");',
        '  process.exit(0);',
        '}',
        'if (args[0] === "usage") {',
        '  process.stdin.resume();',
        '  let sawData = false;',
        '  process.stdin.on("data", () => { sawData = true; });',
        '  process.stdin.on("end", () => {',
        '    if (!sawData) {',
        '      console.error("EOFError: EOF when reading a line");',
        '      process.exit(1);',
        '    }',
        '  });',
        '} else {',
        '  process.exit(2);',
        '}',
      ].join('\n'),
      'utf8',
    );
    await chmod(scriptPath, 0o755);

    const adcRes = await fetchColabUsageFromCli(
      { resolveExecutable: async () => ({ executable: scriptPath }) },
      { authMode: 'adc', timeoutMs: 5000 },
    );
    assert.equal(adcRes.ok, true);
    assert.equal(adcRes.authMode, 'adc');
    assert.equal(adcRes.balance, 88.5);
    assert.equal(adcRes.rateHourly, 1.5);
    assert.equal(adcRes.assignmentsCount, 1);
    assert.equal(adcRes.estimatedHoursRemaining, 59);

    const t0 = Date.now();
    const eofRes = await fetchColabUsageFromCli(
      { resolveExecutable: async () => ({ executable: scriptPath }) },
      { authMode: 'oauth2', timeoutMs: 5000 },
    );
    assert.equal(eofRes.ok, false);
    assert.equal(eofRes.errorCode, 'not_logged_in');
    assert.ok(Date.now() - t0 < 3000, 'should exit immediately on EOF instead of blocking');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ColabQuotaCache enforces TTL, burst guard, in-flight dedup, error handling, and clear generation guard', async () => {
  let calls = 0;
  let nextResp = { ok: true, balance: 42, rateHourly: 2, assignmentsCount: 1, estimatedHoursRemaining: 21, authMode: 'oauth2' };
  const cache = new ColabQuotaCache(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 15));
    return nextResp;
  });

  // Concurrent dedup
  const [a, b] = await Promise.all([cache.getQuota({ ttlSec: 120 }), cache.getQuota({ ttlSec: 120 })]);
  assert.equal(calls, 1);
  assert.equal(a.balance, 42);
  assert.equal(b.balance, 42);

  // TTL hit
  const c = await cache.getQuota({ ttlSec: 120 });
  assert.equal(calls, 1);
  assert.equal(c.balance, 42);

  // 10s manual burst guard
  const d = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(calls, 1);
  assert.equal(d.balance, 42);

  // bypassBurstGuard overrides 10s guard for focus/logout detection
  nextResp = { ok: true, balance: 41, rateHourly: 2, assignmentsCount: 1, estimatedHoursRemaining: 20.5, authMode: 'oauth2' };
  const dBypass = await cache.getQuota({ ttlSec: 120, forceRefresh: true, bypassBurstGuard: true });
  assert.equal(calls, 2);
  assert.equal(dBypass.balance, 41);

  // Transient error preserves last-known-good metrics
  cache.snapshot.fetchedAtMs = Date.now() - 20_000;
  nextResp = { ok: false, errorCode: 'query_failed', error: 'temporary outage', authMode: 'oauth2' };
  const e = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(calls, 3);
  assert.equal(e.ok, true);
  assert.equal(e.balance, 41);
  assert.equal(e.lastError, 'temporary outage');

  // Persistent auth error replaces stale good snapshot so UI guides re-login
  cache.snapshot.fetchedAtMs = Date.now() - 20_000;
  nextResp = { ok: false, errorCode: 'not_logged_in', error: 'please login', authMode: 'oauth2' };
  const f = await cache.getQuota({ ttlSec: 120, forceRefresh: true });
  assert.equal(f.ok, false);
  assert.equal(f.errorCode, 'not_logged_in');

  // clear() invalidates in-flight refresh
  let resolveSlow;
  const slowCache = new ColabQuotaCache(
    () =>
      new Promise((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const p = slowCache.getQuota({ ttlSec: 120, forceRefresh: true });
  slowCache.clear();
  resolveSlow({ ok: true, balance: 99, rateHourly: 0, assignmentsCount: 0, authMode: 'oauth2' });
  await p;
  assert.equal(slowCache.getCached(), null);
});

test('ProviderBalanceCache persists and merges colabQuota with clear cutoff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-cache-'));
  try {
    const cacheFile = join(dir, 'quota-cache.json');
    const c1 = new ProviderBalanceCache({ cacheFilePath: cacheFile });
    await c1.init();
    const ts1 = new Date().toISOString();
    c1.setColabQuotaSnapshot({ ok: true, balance: 15.5, rateHourly: 0, assignmentsCount: 0, fetchedAt: ts1 });
    await c1.flush();

    const c2 = new ProviderBalanceCache({ cacheFilePath: cacheFile });
    await c2.init();
    assert.equal(c2.getColabQuotaSnapshot()?.balance, 15.5);

    c2.clear();
    await c2.flush();
    const c3 = new ProviderBalanceCache({ cacheFilePath: cacheFile });
    await c3.init();
    assert.equal(c3.getColabQuotaSnapshot(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SchedulerStore separates cliPaths.colab from VALID_CLIS and validates colabMonitor backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.deepEqual(store.config.colabMonitor, {
      enabled: false,
      authMode: 'oauth2',
      lowBalanceThreshold: 0,
      idleWarnMinutes: 15,
      idleAutoStopMinutes: 0,
      driveDirectUpload: {
        enabled: false,
        quotaProject: '',
        folderId: '',
        folderName: 'Model_Scheduler_Colab_Outputs',
      },
      presets: [],
    });
    assert.equal(store.config.cliPaths.colab, '');

    const updated = await store.updateColabMonitor({
      enabled: true,
      authMode: 'adc',
      lowBalanceThreshold: 12.5,
      idleWarnMinutes: 20,
      idleAutoStopMinutes: 45,
      driveDirectUpload: {
        enabled: true,
        quotaProject: 'my-gcp-project',
        folderId: '1AbCdEfGhIjKlMnOp',
        folderName: 'Colab_Out',
      },
      presets: [
        {
          id: 'h3-preset',
          name: 'MiniMax H3 Video',
          enabled: true,
          keywords: ['用h3', 'minimax h3'],
          accelerator: 'H100',
          highMem: true, // stripped automatically for H100
          lifecycle: 'persistent',
          sessionName: 'h3-studio',
          confirmBeforeStart: true,
          outputMode: 'drive_resumable',
          driveFolderId: '1AbCdEfGhIjKlMnOp',
          localOutputDir: 'outputs/h3',
          taskPrompt: 'Use FP8 weights',
        },
      ],
    });
    assert.equal(updated.enabled, true);
    assert.equal(updated.authMode, 'adc');
    assert.equal(updated.lowBalanceThreshold, 12.5);
    assert.equal(updated.idleWarnMinutes, 20);
    assert.equal(updated.idleAutoStopMinutes, 45);
    assert.equal(updated.presets[0].highMem, false);

    await assert.rejects(() => store.updateColabMonitor({ authMode: 'invalid' }));
    await assert.rejects(() => store.updateColabMonitor({ lowBalanceThreshold: -5 }));
    await assert.rejects(() =>
      store.updateColabMonitor({ driveDirectUpload: { quotaProject: 'BAD_PROJECT!' } }),
    );
    await assert.rejects(() =>
      store.updateColabMonitor({ driveDirectUpload: { folderId: 'bad' } }),
    );
    await assert.rejects(() =>
      store.updateColabMonitor({
        presets: [{ name: 'Leak', keywords: ['sk-secret1234567890abcdef'] }],
      }),
    );
    await assert.rejects(() =>
      store.updateColabMonitor({
        presets: [{ name: 'BadPath', localOutputDir: '../escape' }],
      }),
    );

    const backup = store.exportSafeConfig(PLUGIN_VERSION);
    assert.deepEqual(backup.config.colabMonitor, updated);

    const badBackup = structuredClone(backup);
    badBackup.config.colabMonitor.authMode = 'cookie';
    await assert.rejects(() => store.importSafeConfig(badBackup, { currentPluginVersion: PLUGIN_VERSION }));

    const badProv = structuredClone(backup);
    badProv.config.providers.bad = {
      id: 'bad',
      name: 'BadColab',
      builtin: false,
      kind: 'payg',
      cli: 'colab',
      enabled: true,
      wireApi: 'chat',
      baseUrl: 'https://api.example.com/v1',
      defaultModel: '',
      timeoutSec: 120,
      fetchedModels: [],
      selectedModels: [],
    };
    await assert.rejects(() => store.importSafeConfig(badProv, { currentPluginVersion: PLUGIN_VERSION }));

    const validBackup = structuredClone(backup);
    validBackup.config.cliPaths.colab = process.platform === 'win32' ? 'C:\\tools\\colab.exe' : '/usr/local/bin/colab';
    const imported = await store.importSafeConfig(validBackup, { currentPluginVersion: PLUGIN_VERSION });
    assert.equal(imported.cliPaths.colab, validBackup.config.cliPaths.colab);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI_SPECS.colab is optional with version subcommand and fetchPyPiLatestVersion parses version', async () => {
  assert.equal(CLI_SPECS.colab.optional, true);
  assert.deepEqual(CLI_SPECS.colab.versionArgs, ['version']);
  assert.equal(CLI_SPECS.colab.installMethod, 'pypi');
  assert.deepEqual(CLI_SPECS.colab.homebrew, { type: 'formula', name: 'google-colab-cli' });
  assert.equal(CLI_SPECS.colab.pypiPackage, 'google-colab-cli');
  assert.deepEqual(Object.keys(CLI_SPECS).slice(0, 2), ['agy', 'colab']);

  const appSrc = await readUiAppSource();
  assert.match(appSrc, /CLI_DISPLAY_ORDER\s*=\s*\['agy',\s*'colab',\s*'codex',\s*'claude',\s*'opencode',\s*'dsh'\]/u);
  assert.equal(appSrc.includes('data-copy-cli-cmd="${esc(c.installHint)}"'), false);

  const ver = await fetchPyPiLatestVersion('google-colab-cli', {
    fetchImpl: async () => new Response(JSON.stringify({ info: { version: '0.9.1' } }), { status: 200 }),
  });
  assert.equal(ver, '0.9.1');

  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-cli-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const mgr = new CliManager(store);
    const cached = mgr.getCachedStates();
    assert.equal(cached.colab.optional, true);
    assert.equal(cached.colab.canAutoInstall, true);
    assert.equal(cached.colab.canAutoUninstall, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('planCliInstall and planCliUninstall support colab via Homebrew, uv, pip, and preserve original source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-colab-plan-'));
  try {
    const brewBin = join(root, 'homebrew', 'bin');
    const cellarColab = join(root, 'homebrew', 'Cellar', 'google-colab-cli');
    const uvDir = join(root, '.local', 'bin');
    const pipDir = join(root, 'py', 'bin');
    await mkdir(brewBin, { recursive: true });
    await mkdir(uvDir, { recursive: true });
    await mkdir(pipDir, { recursive: true });

    const fakeBrew = join(brewBin, 'brew');
    const fakeUv = join(uvDir, 'uv');
    const fakePip = join(pipDir, 'pip3');
    await writeFile(fakeBrew, '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(fakeUv, '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(fakePip, '#!/bin/sh\n', { mode: 0o755 });

    // macOS + Homebrew fresh install (Cellar dir does not exist yet)
    const brewFresh = planCliInstall('colab', {
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      brewExecutable: fakeBrew,
    });
    assert.equal(brewFresh.mode, 'brew');
    assert.equal(brewFresh.action, 'install');
    assert.equal(brewFresh.brewType, 'formula');
    assert.equal(brewFresh.packageName, 'google-colab-cli');

    // macOS + Homebrew existing upgrade & uninstall
    await mkdir(cellarColab, { recursive: true });
    const brewLocated = {
      executable: join(brewBin, 'colab'),
      displayPath: join(brewBin, 'colab'),
      source: 'homebrew',
    };
    const brewUp = planCliInstall('colab', {
      located: brewLocated,
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      brewExecutable: fakeBrew,
    });
    assert.equal(brewUp.mode, 'brew');
    assert.equal(brewUp.action, 'upgrade');
    const brewRm = planCliUninstall('colab', brewLocated, {
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      brewExecutable: fakeBrew,
    });
    assert.equal(brewRm.mode, 'brew');
    assert.equal(brewRm.packageName, 'google-colab-cli');

    // Linux with uv prefers uv tool install / upgrade / uninstall
    const uvFresh = planCliInstall('colab', {
      env: { PATH: `${uvDir}:${pipDir}` },
      home: root,
      platform: 'linux',
      brewExecutable: null,
    });
    assert.equal(uvFresh.mode, 'uv');
    assert.equal(uvFresh.action, 'install');
    assert.equal(uvFresh.packageName, 'google-colab-cli');

    const uvLocated = { executable: join(root, '.local/share/uv/tools/google-colab-cli/bin/colab'), displayPath: join(uvDir, 'colab'), source: 'uv' };
    const uvUp = planCliInstall('colab', { located: uvLocated, env: { PATH: uvDir }, home: root, platform: 'linux', brewExecutable: null });
    assert.equal(uvUp.mode, 'uv');
    assert.equal(uvUp.action, 'upgrade');
    const uvRm = planCliUninstall('colab', uvLocated, { env: { PATH: uvDir }, home: root, platform: 'linux', brewExecutable: null });
    assert.equal(uvRm.mode, 'uv');

    // Linux with only pip3 falls back to pip
    const pipFresh = planCliInstall('colab', {
      env: { PATH: pipDir },
      home: join(root, 'empty-home'),
      platform: 'linux',
      brewExecutable: null,
    });
    assert.equal(pipFresh.mode, 'pip');
    assert.equal(pipFresh.action, 'install');

    const pipLocated = { executable: join(pipDir, 'colab'), displayPath: join(pipDir, 'colab'), source: 'pip' };
    const pipRm = planCliUninstall('colab', pipLocated, { env: { PATH: pipDir }, home: join(root, 'empty-home'), platform: 'linux', brewExecutable: null });
    assert.equal(pipRm.mode, 'pip');

    // Custom path preserves original source and refuses auto-overwrite/uninstall
    const customLocated = { executable: '/custom/bin/colab', displayPath: '/custom/bin/colab', source: 'custom' };
    assert.equal(
      planCliInstall('colab', { located: customLocated, env: { PATH: uvDir }, home: root, platform: 'linux', brewExecutable: null }).mode,
      'manual',
    );
    assert.equal(
      planCliUninstall('colab', customLocated, { env: { PATH: uvDir }, home: root, platform: 'linux', brewExecutable: null }).mode,
      'manual',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP server exposes Colab tools only on app surface, enforces running lock, and redacts diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-mcp-'));
  try {
    const appSrv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    const appClient = new Client({ name: 'test-app', version: '1.0.0' });
    await Promise.all([appSrv.server.connect(t1), appClient.connect(t2)]);

    const appTools = (await appClient.listTools()).tools.map((t) => t.name);
    assert.ok(appTools.includes('app_refresh_colab_quota'));
    assert.ok(appTools.includes('app_save_colab_monitor'));

    // Save config works when idle
    const saveOk = await appClient.callTool({
      name: 'app_save_colab_monitor',
      arguments: { enabled: true, authMode: 'oauth2', lowBalanceThreshold: 20 },
    });
    assert.notEqual(saveOk.isError, true);
    assert.equal(saveOk.structuredContent.config.colabMonitor.enabled, true);

    // Locked while a run is active
    appSrv.router.activeRuns.set('run-lock-1', { id: 'run-lock-1', stage: 'plan', startedAt: Date.now(), branches: [] });
    try {
      const saveLocked = await appClient.callTool({
        name: 'app_save_colab_monitor',
        arguments: { enabled: false },
      });
      assert.equal(saveLocked.isError, true);
      assert.equal(saveLocked.structuredContent.code, 'CONFIG_LOCKED_WHILE_RUNNING');
    } finally {
      appSrv.router.activeRuns.delete('run-lock-1');
    }

    // Diagnostics include sanitized colabMonitor without balance values
    const report = buildDiagnosticsReport({
      pluginVersion: PLUGIN_VERSION,
      config: appSrv.store.getConfig(),
      publicKeys: {},
      cliStates: appSrv.cliManager.getCachedStates(),
      colabQuota: {
        ok: true,
        balance: 987.65,
        rateHourly: 2.34,
        assignmentsCount: 1,
        fetchedAt: '2026-12-26T00:00:00.000Z',
        errorCode: '',
      },
      runs: [],
    });
    assert.deepEqual(report.colabMonitor, {
      enabled: true,
      authMode: 'oauth2',
      ok: true,
      fetchedAt: '2026-12-26T00:00:00.000Z',
      errorCode: '',
    });
    assert.equal(JSON.stringify(report.colabMonitor).includes('987.65'), false);

    await appClient.close();
    await appSrv.server.close();

    for (const surface of ['cli', 'ide']) {
      const s = await createSchedulerServer({ dataDir: dir, hostSurface: surface });
      const [c1, c2] = InMemoryTransport.createLinkedPair();
      const cl = new Client({ name: `test-${surface}`, version: '1.0.0' });
      await Promise.all([s.server.connect(c1), cl.connect(c2)]);
      const names = (await cl.listTools()).tools.map((t) => t.name);
      assert.equal(names.includes('app_refresh_colab_quota'), false, `${surface} must omit app_refresh_colab_quota`);
      assert.equal(names.includes('app_save_colab_monitor'), false, `${surface} must omit app_save_colab_monitor`);
      await cl.close();
      await s.server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('app_refresh_colab_quota deduplicates background auth warnings and returns colabCli', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-bg-'));
  try {
    const mockBin = join(dir, 'colab-mock.mjs');
    const stateFile = join(dir, 'logged-in.flag');
    await writeFile(
      mockBin,
      [
        'import { existsSync, rmSync } from "node:fs";',
        `const flag = ${JSON.stringify(stateFile)};`,
        'if (process.argv[2] === "version") { console.log("0.8.1"); process.exit(0); }',
        'if (process.argv[2] === "logout") { rmSync(flag, { force: true }); console.log("Logged out."); process.exit(0); }',
        'if (existsSync(flag)) {',
        '  console.log("Current balance: 10.00 compute units");',
        '  console.log("Usage rate: 0.00/hr");',
        '  console.log("Active assignments: 0");',
        '  process.exit(0);',
        '}',
        'console.error("EOFError: EOF when reading a line");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    await chmod(mockBin, 0o755);

    const appSrv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    const appClient = new Client({ name: 'test-app-bg', version: '1.0.0' });
    await Promise.all([appSrv.server.connect(t1), appClient.connect(t2)]);

    const origResolve = appSrv.cliManager.resolveExecutable.bind(appSrv.cliManager);
    appSrv.cliManager.resolveExecutable = async (id) =>
      id === 'colab' ? { id: 'colab', installed: true, executable: mockBin, displayPath: mockBin } : origResolve(id);
    const origDetectOne = appSrv.cliManager.detectOne.bind(appSrv.cliManager);
    appSrv.cliManager.detectOne = async (id, opts) => {
      if (id === 'colab') {
        const fakeState = {
          ...appSrv.cliManager.getCachedStates().colab,
          installed: true,
          executable: mockBin,
          displayPath: mockBin,
          version: '0.8.1',
          checkedAt: new Date().toISOString(),
        };
        appSrv.cliManager.cache.set('colab', {
          state: fakeState,
          detectedAtMs: Date.now(),
          latestCheckedAtMs: 0,
          latestFailedAtMs: 0,
        });
        return fakeState;
      }
      return origDetectOne(id, opts);
    };

    const warnEvents = [];
    const infoEvents = [];
    const origWarn = appSrv.logger.warn.bind(appSrv.logger);
    const origInfo = appSrv.logger.info.bind(appSrv.logger);
    appSrv.logger.warn = (cat, evt, msg, meta) => {
      if (evt === 'quota.colab.failed') warnEvents.push(msg);
      return origWarn(cat, evt, msg, meta);
    };
    appSrv.logger.info = (cat, evt, msg, meta) => {
      if (evt === 'quota.colab.refresh') infoEvents.push(meta);
      return origInfo(cat, evt, msg, meta);
    };

    // First background probe logs warning once
    const p1 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true },
    });
    assert.equal(p1.structuredContent.colabQuota.ok, false);
    assert.equal(p1.structuredContent.colabQuota.errorCode, 'not_logged_in');
    assert.equal(p1.structuredContent.colabCli.installed, true);
    assert.equal(warnEvents.length, 1);

    // Second consecutive background probe with same errorCode suppresses duplicate warning
    const p2 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true },
    });
    assert.equal(p2.structuredContent.colabQuota.errorCode, 'not_logged_in');
    assert.equal(warnEvents.length, 1);

    // Simulate user completing login in terminal
    await writeFile(stateFile, 'ok', 'utf8');
    const p3 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true },
    });
    assert.equal(p3.structuredContent.colabQuota.ok, true);
    assert.equal(p3.structuredContent.colabQuota.balance, 10);
    assert.equal(p3.structuredContent.colabCli.installed, true);
    assert.equal(infoEvents.length, 1);

    // Consecutive unchanged background signed-in probe suppresses duplicate info log
    const p4 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true, bypassBurstGuard: true },
    });
    assert.equal(p4.structuredContent.colabQuota.ok, true);
    assert.equal(infoEvents.length, 1);

    // Simulate terminal logout within 10s of login: bypassBurstGuard immediately detects not_logged_in
    await rm(stateFile, { force: true });
    const p5 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true, bypassBurstGuard: true },
    });
    assert.equal(p5.structuredContent.colabQuota.ok, false);
    assert.equal(p5.structuredContent.colabQuota.errorCode, 'not_logged_in');
    assert.equal(warnEvents.length, 2);

    // Sign back in and verify app_colab_logout returns refreshed post-logout colabQuota
    await writeFile(stateFile, 'ok', 'utf8');
    const p6 = await appClient.callTool({
      name: 'app_refresh_colab_quota',
      arguments: { forceRefresh: true, background: true, bypassBurstGuard: true },
    });
    assert.equal(p6.structuredContent.colabQuota.ok, true);
    const logoutRes = await appClient.callTool({ name: 'app_colab_logout', arguments: {} });
    assert.equal(logoutRes.structuredContent.ok, true);
    assert.equal(logoutRes.structuredContent.colabQuota.ok, false);
    assert.equal(logoutRes.structuredContent.colabQuota.errorCode, 'not_logged_in');

    await appClient.close();
    await appSrv.server.close();
    await appSrv.providerBalanceCache?.flush?.().catch(() => {});
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('UI wires bounded Colab auth-watch polling and focus auto-refresh', async () => {
  const appSrc = await readUiAppSource();
  for (const snippet of [
    'COLAB_AUTH_WAIT_ERROR_CODES',
    'COLAB_LIVE_SYNC_INTERVAL_MS',
    'function ensureColabAuthPolling()',
    'async function probeColabStatus(',
    'async function probeColabAuthReady()',
    'function handleColabReturnFocus()',
    "window.addEventListener('focus', handleColabReturnFocus);",
    'data-colab-login-cmd="1"',
    'stopColabAuthPolling();',
    'background: true',
    'bypassBurstGuard: true',
    'function clearColabSignedInState(',
    'uiState.colabExecResult = null;',
    "uiState.colabFilesError = '';",
    'uiState.confirmStopColabTarget = null;',
    'uiState.confirmStopAllColab = false;',
    'uiState.confirmDeleteColabPath = null;',
    'const colabSignedIn = Boolean(colabInstalled && colabQuota?.ok);',
    'const createDisabled = !colabSignedIn || busy;',
    'id="btn-colab-create"${createDisabled ? \' disabled\' : \'\'}',
  ]) {
    assert.ok(appSrc.includes(snippet), `src/ui/app.js missing ${snippet}`);
  }
  assert.equal(
    translateServerMessage('zh', 'Google Colab CLI is not signed in. Please run `colab usage` in a terminal to authorize.'),
    t('zh', 'colabNotLoggedIn'),
  );
  assert.equal(
    translateServerMessage('zh', 'Google Colab authorization expired or failed. Please sign in again.'),
    t('zh', 'colabAuthFailed'),
  );
  assert.equal(
    translateServerMessage('zh', 'Unable to access OS keyring for Google Colab credentials.'),
    t('zh', 'colabKeyringError'),
  );
  assert.equal(
    translateServerMessage('zh', 'Google Colab CLI (colab) is not installed.'),
    t('zh', 'colabCliMissing'),
  );
});
