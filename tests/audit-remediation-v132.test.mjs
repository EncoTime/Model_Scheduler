import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProviderBalanceCache, queryKeyBalance, queryNewApiSystemBalance } from '../src/server/balance.mjs';
import { validateConfiguredCliPath } from '../src/server/cli-manager.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { isValidLogDir } from '../src/server/logger.mjs';
import {
  extractPackyCatalogSummary,
  getPackyGroupCompliance,
  isPackyCodeProvider,
  isPackyConsoleUrl,
} from '../src/server/packycode.mjs';
import { createDeltaRedactor, redactSecrets } from '../src/server/redactor.mjs';
import { resolveRuntimeRunner } from '../src/server/router.mjs';
import { quoteCmdArg } from '../src/server/runners/base.mjs';
import { SchedulerStore } from '../src/server/store.mjs';

// ---- P0 Tests ----

test('P0-C1: non-PackyCode system balance credentials never exfiltrate to www.packyapi.ai', async () => {
  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(url);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ success: true, data: { quota: 5_000_000, used_quota: 0, quota_per_unit: 500_000 } });
      },
    };
  };

  // Direct helper with empty consoleUrl fails closed instead of defaulting to PackyCode
  const emptyUrlRes = await queryNewApiSystemBalance({
    consoleUrl: '',
    systemAccessToken: 'sys-private-secret-123456',
    userId: '42',
    fetchImpl: fakeFetch,
  });
  assert.equal(emptyUrlRes.ok, false);
  assert.equal(emptyUrlRes.errorCode, 'no_url');
  assert.equal(seenUrls.length, 0);

  // Custom self-hosted New-API provider with empty consoleUrl uses its own baseUrl origin, NOT packyapi.ai
  const cache = new ProviderBalanceCache();
  const customRes = await cache.refreshProvider({
    provider: { id: 'my-relay', name: 'My Relay', templateId: 'custom', kind: 'payg', consoleUrl: '' },
    baseUrl: 'https://relay.example.com/v1',
    keyEntries: [],
    balanceAuth: { consoleUrl: '', systemAccessToken: 'sys-private-secret-123456', userId: '42' },
    fetchImpl: fakeFetch,
  });
  assert.equal(customRes.ok, true);
  assert.deepEqual(seenUrls, ['https://relay.example.com/api/user/self']);
});

test('P0-C2: quoteCmdArg maintains even quote parity across Pass 1 and Pass 2 (.cmd %* re-parse)', () => {
  const payloads = [
    'a"&calc&"b',
    'foo\\" & whoami | bar',
    'a%"&calc&"%b',
    '"&notepad&"',
    'trailing\\slash\\',
  ];
  for (const payload of payloads) {
    const quoted = quoteCmdArg(payload);
    // Simulate Pass 1 stripping carets outside quotes (only ^% exists outside quotes now)
    const pass2 = quoted.replace(/\^%/gu, '%');
    // Walk pass2 and verify NO shell operator (`&`, `|`, `<`, `>`, `(`, `)`) ever appears outside quotes
    let inQuote = false;
    for (let i = 0; i < pass2.length; i++) {
      const ch = pass2[i];
      if (ch === '"') {
        inQuote = !inQuote;
        continue;
      }
      if (!inQuote) {
        assert.equal(
          /[&|<>()]/u.test(ch),
          false,
          `Shell metacharacter "${ch}" escaped quotes in Pass 2 for payload ${JSON.stringify(payload)}: ${pass2}`,
        );
      }
    }
    assert.equal(inQuote, false, `Unbalanced quotes in Pass 2 for payload ${JSON.stringify(payload)}: ${pass2}`);
  }
});

test('P0-H1: explicit runner="opencode" is blocked on non-subscription PAYG providers', async () => {
  const cliManager = {
    async resolveExecutable(id) {
      return { executable: `/usr/local/bin/${id}` };
    },
  };
  const paygProvider = {
    id: 'openai-1',
    name: 'OpenAI',
    kind: 'payg',
    cli: 'auto',
    wireApi: 'responses',
    defaultBaseUrl: 'https://api.openai.com/v1',
    baseUrl: '',
  };
  const res = await resolveRuntimeRunner({
    provider: paygProvider,
    slot: { runner: 'opencode', model: 'gpt-5' },
    stage: 'plan',
    cliManager,
    hasApiKey: true,
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /OpenCode CLI only supports/iu);
});

test('P0-H2 & H8: PackyCode custom baseUrl override stops Packy routing, FQDN trailing dot blocked, prototype tokenGroup safe', async () => {
  // Repurposed packycode template with non-Packy baseUrl must NOT send key to packyapi.ai
  const repurposed = {
    id: 'packycode-codex',
    templateId: 'packycode-codex',
    baseUrl: 'https://custom-relay.example.com/v1',
    defaultBaseUrl: 'https://cf.api.fan',
    tokenGroup: 'codex',
  };
  assert.equal(isPackyCodeProvider(repurposed), false);
  const seen = [];
  await queryKeyBalance({
    providerId: repurposed.id,
    templateId: repurposed.templateId,
    tokenGroup: repurposed.tokenGroup,
    baseUrl: repurposed.baseUrl,
    apiKey: 'sk-custom-relay-key-123456',
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: false, status: 404, async text() { return ''; } };
    },
  });
  assert.ok(seen.every((u) => !u.includes('packyapi.ai')), `Leaked key to packyapi.ai: ${seen.join(', ')}`);

  // Trailing FQDN dot on Packy console URL is caught
  assert.equal(isPackyConsoleUrl('https://www.packyapi.ai.'), true);

  // Prototype keys as tokenGroup must NOT produce restricted=true or throw
  for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
    const comp = getPackyGroupCompliance({
      templateId: 'packycode',
      defaultBaseUrl: 'https://cf.api.fan',
      tokenGroup: protoKey,
    });
    assert.equal(comp.restricted, false);
    assert.equal(comp.requiredCli, '');
    assert.equal(comp.skipHttpProbe, false);
  }
  const summary = extractPackyCatalogSummary({
    usable_group: { constructor: 'bad', toString: 'bad', default: 'Default' },
    data: [{ model_name: 'gpt-5', enable_groups: ['constructor', 'default'], supported_endpoint_types: ['openai'] }],
  });
  const ctorGroup = summary.groups.find((g) => g.id === 'constructor');
  assert.equal(ctorGroup?.thirdParty, true);
  assert.equal(ctorGroup?.requiredCli, '');
});

test('P0-H3: validateConfiguredCliPath rejects Windows UNC and device paths', () => {
  assert.equal(validateConfiguredCliPath('\\\\attacker.tld\\share\\codex.exe', 'win32').ok, false);
  assert.equal(validateConfiguredCliPath('\\\\attacker.tld\\share\\codex.exe', 'linux', { allowAnyOs: true }).ok, false);
  assert.equal(validateConfiguredCliPath('\\\\.\\pipe\\codex', 'win32').ok, false);
  assert.equal(validateConfiguredCliPath('\\\\?\\C:\\Tools\\codex.exe', 'win32').ok, false);
  assert.equal(validateConfiguredCliPath('//evil-server/share/codex', 'darwin').ok, false);
  assert.equal(validateConfiguredCliPath('//evil-server/share/codex', 'linux', { allowAnyOs: true }).ok, false);
  assert.equal(validateConfiguredCliPath('//evil-server/share/codex.exe', 'win32').ok, false);
  assert.equal(validateConfiguredCliPath('C:\\Tools\\codex.exe', 'win32').ok, true);
  assert.equal(validateConfiguredCliPath('/opt/bin/codex', 'darwin').ok, true);
});

test('P0-H5: isValidLogDir blocks traversal (..), double-slash (//etc), UNC, and /lib /Library /private/etc prefixes', () => {
  assert.equal(isValidLogDir('/tmp/../etc', { platform: 'linux' }), false);
  assert.equal(isValidLogDir('//etc', { platform: 'linux' }), false);
  assert.equal(isValidLogDir('//etc/nginx', { platform: 'linux' }), false);
  assert.equal(isValidLogDir('//evil-server/share/logs', { platform: 'darwin' }), false);
  assert.equal(isValidLogDir('//evil-server/share/logs', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('//evil-server/share/logs', { platform: 'linux', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('/lib/systemd', { platform: 'linux' }), false);
  assert.equal(isValidLogDir('/lib64/security', { platform: 'linux' }), false);
  assert.equal(isValidLogDir('/Library/LaunchDaemons', { platform: 'darwin' }), false);
  assert.equal(isValidLogDir('/private/etc/ssl', { platform: 'darwin' }), false);
  assert.equal(isValidLogDir('C:\\Temp\\..\\Windows\\System32', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('\\\\attacker\\share\\logs', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('/tmp/model-scheduler-logs', { platform: 'darwin' }), true);
});

test('P0-H6 & M17: redactor covers AIza/xai- trailing hyphens, chunked *_AUTH_TOKEN = and special chars, and long = tokens', () => {
  const aizaEndHyphen = `AIza${'A'.repeat(29)}-`;
  const xaiEndHyphen = `xai-${'a'.repeat(19)}-`;
  assert.equal(redactSecrets(`key=${aizaEndHyphen} end`), 'key=AIza[redacted] end');
  assert.equal(redactSecrets(`key=${xaiEndHyphen} end`), 'key=xai-[redacted] end');

  // Chunked `OPENAI_AUTH_TOKEN = <secret>`
  const r1 = createDeltaRedactor([]);
  const out1 = r1.write('OPENAI_AUTH_TOKEN = abcde') + r1.write('fghij12345\n') + r1.flush();
  assert.ok(!out1.includes('abcdefghij12345') && !out1.includes('fghij12345'), `Leaked auth token: ${out1}`);

  // Chunked `OPENAI_API_KEY=pass!word` + `1234567890`
  const r2 = createDeltaRedactor([]);
  const out2 = r2.write('OPENAI_API_KEY=pass!word') + r2.write('1234567890 ') + r2.flush();
  assert.ok(!out2.includes('pass!word') && !out2.includes('1234567890'), `Leaked env secret with !: ${out2}`);

  // >1024-char Bearer token containing `=` does not leak trailing segment
  const longBearer = `Bearer ${'A'.repeat(600)}=${'B'.repeat(600)}`;
  const r3 = createDeltaRedactor([]);
  const out3 = r3.write(longBearer.slice(0, 1100)) + r3.write(longBearer.slice(1100) + ' ok') + r3.flush();
  assert.ok(!out3.includes('BBBBBBBB'), `Leaked >1024 char = bearer tail: ${out3}`);
  assert.ok(out3.endsWith(' ok'));
});

test('P0-H7: store backup rejects Object.prototype keys and reserved provider IDs; diagnostics scrubs local paths and tolerates nulls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-p0-h7-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const baseBackup = store.exportSafeConfig('1.3.1');

    for (const badId of ['valueOf', 'hasOwnProperty', '__subscriptions__', 'subscriptions', '']) {
      const bad = structuredClone(baseBackup);
      bad.config.providers[badId] = {
        id: badId,
        name: `Bad ${badId || 'empty'}`,
        kind: 'payg',
        cli: 'auto',
        wireApi: 'chat',
      };
      await assert.rejects(
        () => store.importSafeConfig(bad, { currentPluginVersion: '1.3.1' }),
        /配置参数错误/u,
        `Should reject provider id "${badId}"`,
      );
    }

    // Diagnostics handles missing/prototype keys, null array items, and strips local paths
    const report = buildDiagnosticsReport({
      pluginVersion: '1.3.1',
      config: {
        providers: { valueOf: { kind: 'payg', cli: 'auto', enabled: true, wireApi: 'chat', defaultModel: '' } },
        triggers: [null, { enabled: true }],
        routing: { plan: [null, { runner: 'auto' }], implement: [] },
      },
      publicKeys: {},
      cliStates: {},
      agyQuota: { ok: true, groups: [null, { group: 'Gemini', minRemainingPercent: 80 }] },
      opencodeQuota: { ok: true, windows: [null, { id: '5h', remainingPercent: 90 }] },
      runs: [
        {
          id: 'r1',
          stage: 'implement',
          status: 'failed',
          attempts: [{ providerId: 'codex', model: 'gpt-5', outcome: 'failed', error: 'ENOENT /Users/alice/secret-proj/src/a.js' }],
        },
      ],
      secrets: [],
    });
    assert.equal(report.providers.valueOf.healthyKeyCount, 0);
    assert.ok(!report.recentRuns[0].attempts[0].error.includes('/Users/alice'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- P1-A Tests ----

import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { classifyFailure, FAILURE_KINDS } from '../src/server/failures.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import {
  filterGitChangesByTargetFiles,
  ModelRouter,
  normalizeTargetFiles,
  normalizeWorkspaceKey,
} from '../src/server/router.mjs';

test('P1-A: active-run lock blocks app_cli_set_path/uninstall/apply_update and skips config.json write in app_fetch_models/app_test_key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-p1a-lock-'));
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = '1';
  const origFetch = globalThis.fetch;
  try {
    const ws = join(dir, 'ws');
    await mkdir(ws, { recursive: true });
    const { server, store, router } = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const prov = await store.addProvider({ templateId: 'openai', name: 'Live-Fetch-Target' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-live-fetch-12345678' });
    await store.updateRouting({
      plan: [{ id: 's1', providerId: prov.id, model: 'gpt-5', label: 'P1', enabled: true, runner: 'http' }],
      implement: [],
    });

    let entered;
    const enteredPromise = new Promise((r) => { entered = r; });
    router.runners = {
      http: async ({ signal }) => {
        entered();
        await new Promise((r) => {
          if (signal.aborted) return r();
          signal.addEventListener('abort', r, { once: true });
        });
        return { ok: false, aborted: true, error: 'aborted', durationMs: 5, stdout: '', stderr: '' };
      },
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-ui', version: '1.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const started = router.startRun({ stage: 'plan', prompt: 'plan', workspacePath: ws });
    assert.equal(started.ok, true);
    await enteredPromise;

    // Mock /models fetch returning 2 models while run is active
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      async text() {
        return JSON.stringify({ data: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }] });
      },
    });

    const fetchRes = await client.callTool({ name: 'app_fetch_models', arguments: { providerId: prov.id } });
    assert.notEqual(fetchRes.isError, true);
    assert.equal(fetchRes.structuredContent?.ok, true);
    assert.equal(fetchRes.structuredContent?.configWriteSkipped, true);
    assert.deepEqual(store.config.providers[prov.id].fetchedModels, []);

    const keyId = store.secrets.keys[prov.id][0].id;
    const testKeyRes = await client.callTool({ name: 'app_test_key', arguments: { providerId: prov.id, keyId } });
    assert.notEqual(testKeyRes.isError, true);
    assert.equal(testKeyRes.structuredContent?.ok, true);
    // Must NOT persist fetchedModels into config.json while run is active
    assert.deepEqual(store.config.providers[prov.id].fetchedModels, []);

    router.cancelActiveRun(started.runId);
    await router.waitForRun(started.runId, { waitMs: 2000 });
    await client.close();
  } finally {
    globalThis.fetch = origFetch;
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-A (H9 & M3): monorepo subdir parallel Stage 3 aligns git status repoRoot paths with targetFiles and filters diffStat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-p1a-monorepo-'));
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  try {
    const repo = join(dir, 'mono');
    const pkgApp = join(repo, 'packages', 'app');
    await mkdir(join(pkgApp, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });

    // filterGitChangesByTargetFiles maps workspace-relative targets to repoRoot-relative git paths & filters diffStat
    const scoped = filterGitChangesByTargetFiles(
      {
        isGitRepo: true,
        repoRoot: repo,
        preExistingFiles: [],
        newlyChangedFiles: ['packages/app/src/a.js', 'packages/app/src/sibling.js', 'README.md'],
        allChangedFiles: ['packages/app/src/a.js', 'packages/app/src/sibling.js', 'README.md'],
        diffStat:
          ' packages/app/src/a.js | 3 +++\n packages/app/src/sibling.js | 2 ++\n 2 files changed, 5 insertions(+)',
      },
      ['src/a.js'],
      { workspacePath: pkgApp, repoRoot: repo },
    );
    assert.deepEqual(scoped.newlyChangedFiles, ['packages/app/src/a.js']);
    assert.ok(scoped.diffStat.includes('packages/app/src/a.js'));
    assert.ok(!scoped.diffStat.includes('sibling.js'));

    // End-to-end parallel Stage 3 inside monorepo subdir should NOT falsely flag valid file as outOfScope
    const store = new SchedulerStore(join(dir, 'data'));
    await store.init();
    const prov = await store.addProvider({ templateId: 'openai', name: 'Mono-Impl' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-mono-12345678' });
    await store.updateRouting({
      implementMode: 'parallel',
      implementConcurrency: 2,
      plan: [],
      implement: [{ id: 'm1', providerId: prov.id, model: 'gpt-5', label: 'M1', enabled: true, runner: 'codex' }],
    });
    const router = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return { executable: '/bin/codex' }; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        codex: async () => {
          await writeFile(join(pkgApp, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
          return { ok: true, output: 'done', durationMs: 10, exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    const res = await router.execute({
      stage: 'implement',
      prompt: 'edit a.js',
      workspacePath: pkgApp,
      targetFiles: ['src/a.js'],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.git?.newlyChangedFiles, ['packages/app/src/a.js']);
    assert.deepEqual(res.git?.outOfScopeChangedFiles, []);

    // macOS case-insensitivity check
    if (process.platform === 'darwin') {
      assert.deepEqual(normalizeTargetFiles(['src/App.js'], pkgApp), normalizeTargetFiles(['src/app.js'], pkgApp));
      assert.equal(normalizeWorkspaceKey('/tmp'), normalizeWorkspaceKey('/private/tmp'));
    }
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-A (M4, M5, M6, M7, M8): failures ordering & explicit aborted=false, non-penalizing recordKeyOutcome, stale key abort, race user-abort, net-retry budget', async () => {
  // M4: CLI internal AbortError with explicit aborted=false must NOT be globalFatal ABORTED
  const cliAbort = classifyFailure({ aborted: false, status: null, stderr: 'AbortError: upstream socket aborted' });
  assert.notEqual(cliAbort.kind, FAILURE_KINDS.ABORTED);
  assert.notEqual(cliAbort.globalFatal, true);

  // M4: CLI 400 invalid_request_error mentioning "forbidden" without numeric status must be CLIENT_ERROR, not AUTH_INVALID
  const cliForbiddenParam = classifyFailure({
    aborted: false,
    status: null,
    stderr: 'invalid_request_error: parameter reasoning_effort is forbidden for this model',
  });
  assert.equal(cliForbiddenParam.kind, FAILURE_KINDS.CLIENT_ERROR);
  assert.equal(cliForbiddenParam.penalizeKey, false);

  // M5: recordKeyOutcome with failure.penalizeKey === false must NOT increment 24h failCount
  const dir = await mkdtemp(join(tmpdir(), 'ms-p1a-m5-'));
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'openai', name: 'M5-Test' });
    const added = await store.addKey(prov.id, { label: 'K1', secret: 'sk-m5-12345678' });
    const keyId = added?.id || store.secrets.keys[prov.id][0].id;
    await store.recordKeyOutcome(prov.id, keyId, {
      ok: false,
      latencyMs: 50,
      failure: classifyFailure({ status: 404, message: 'HTTP 404: /models not supported' }),
    });
    const pub = store.getPublicKeys(prov.id)[0];
    assert.equal(pub.failCount, 0);
    assert.equal(pub.status, 'unknown');

    // M7: user-aborted unsettled race branch is recorded as failed[aborted], not cancelled_by_race
    const prov2 = await store.addProvider({ templateId: 'deepseek', name: 'M7-B' });
    await store.addKey(prov2.id, { label: 'K2', secret: 'sk-m7-22345678' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'r1', providerId: prov.id, model: 'gpt-5', label: 'A', enabled: true, runner: 'http' },
        { id: 'r2', providerId: prov2.id, model: 'deepseek-chat', label: 'B', enabled: true, runner: 'http' },
      ],
      implement: [],
    });
    let bothStarted = 0;
    let resolveBoth;
    const bothPromise = new Promise((r) => { resolveBoth = r; });
    const raceRouter = new ModelRouter({
      store,
      cliManager: { async resolveExecutable() { return null; } },
      agyQuotaCache: { async getQuota() { return null; } },
      customRunners: {
        http: async () => {
          bothStarted++;
          if (bothStarted >= 2) resolveBoth();
          // Intentionally ignore signal to exceed RACE_TEARDOWN_GRACE_MS (250ms)
          await new Promise((r) => setTimeout(r, 400));
          return { ok: false, aborted: true, error: 'late', durationMs: 400, stdout: '', stderr: '' };
        },
      },
    });
    const startedRace = raceRouter.startRun({ stage: 'plan', prompt: 'race abort test', workspacePath: '' });
    assert.equal(startedRace.ok, true);
    await bothPromise;
    raceRouter.cancelActiveRun(startedRace.runId);
    const raceDone = await raceRouter.waitForRun(startedRace.runId, { waitMs: 2000 });
    assert.equal(raceDone.result.status, 'aborted');
    assert.ok(
      raceDone.result.attempts.every((a) => a.outcome !== 'cancelled_by_race'),
      `User abort must not mislabel branches as cancelled_by_race: ${JSON.stringify(raceDone.result.attempts)}`,
    );
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }

  // M8: fetchWithRetry stops cleanly when retry budget is exhausted after retryable HTTP response
  let calls = 0;
  const r = await fetchWithRetry('https://example.test/budget', {
    timeoutMs: 150,
    maxRetries: 3,
    baseDelayMs: 100,
    maxDelayMs: 100,
    fetchImpl: async () => {
      calls++;
      await new Promise((res) => setTimeout(res, 60));
      return new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
    },
  });
  assert.equal(r.response.status, 503);
  assert.ok(calls <= 2, `Expected budget-bounded retries, got ${calls}`);
});

// ---- P1-B Tests (Runners) ----

import { runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { buildIsolatedRunnerEnv, nextRecursionDepth, runChildProcess } from '../src/server/runners/base.mjs';
import { parseDshOutput } from '../src/server/runners/dsh-runner.mjs';
import { applyThinkingParams, buildGeminiRequest, runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';

test('P1-B (base.mjs): nextRecursionDepth handles malformed env, isolated env strips extended third-party keys, throwing onProgress is safe', async () => {
  assert.equal(nextRecursionDepth({ MODEL_SCHEDULER_DEPTH: 'abc' }), '1');
  assert.equal(nextRecursionDepth({ MODEL_SCHEDULER_DEPTH: '-3' }), '1');
  assert.equal(nextRecursionDepth({ MODEL_SCHEDULER_DEPTH: '2' }), '3');

  const isolated = buildIsolatedRunnerEnv(
    {},
    {
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Test: 1',
      OPENROUTER_API_KEY: 'sk-or-1234',
      MINIMAX_API_KEY: 'mm-1234',
      PATH: '/usr/bin',
    },
  );
  assert.equal(isolated.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(isolated.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(isolated.OPENROUTER_API_KEY, undefined);
  assert.equal(isolated.MINIMAX_API_KEY, undefined);
  assert.equal(isolated.PATH, '/usr/bin');

  const ac = new AbortController();
  ac.abort();
  const preAborted = await runChildProcess({ executable: process.execPath, args: ['-v'], signal: ac.signal });
  assert.equal(preAborted.stdoutTruncated, false);

  const dir = await mkdtemp(join(tmpdir(), 'ms-p1b-base-'));
  try {
    const script = join(dir, 'ok.mjs');
    await writeFile(script, 'console.log("hello-progress");\n', 'utf8');
    const res = await runChildProcess({
      executable: script,
      onProgress() {
        throw new Error('boom inside callback');
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout.trim(), 'hello-progress');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-B (http-runner.mjs): query preservation, OpenAI max->xhigh clamp, HTTP 200 error & terminal flags, >200B stderr diag, stream abort', async () => {
  // Query parameter preservation across Gemini & Chat endpoints
  const gemReq = buildGeminiRequest({
    baseUrl: 'https://proxy.example.com/google?api-version=2025-01-01',
    model: 'gemini-3-flash',
    apiKey: 'AIzaTest1234567890123456789012345',
    sysPrompt: 'sys',
    prompt: 'hi',
  });
  assert.equal(
    gemReq.endpoint,
    'https://proxy.example.com/google/v1beta/models/gemini-3-flash:generateContent?api-version=2025-01-01',
  );

  let capturedUrl = '';
  const chatRes = await runHttpTask({
    baseUrl: 'https://api.openai.com/v1?api-version=2025-04-01',
    wireApi: 'chat',
    model: 'gpt-5.4',
    apiKey: 'sk-test-1234567890',
    effort: 'max',
    prompt: 'plan',
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      const parsedBody = JSON.parse(init.body);
      assert.equal(parsedBody.reasoning_effort, 'xhigh');
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(chatRes.ok, true);
  assert.equal(
    capturedUrl,
    'https://api.openai.com/v1/chat/completions?api-version=2025-04-01',
  );

  // OpenAI Responses max -> xhigh, while MiniMax retains max
  const oaiRespBody = {};
  applyThinkingParams(oaiRespBody, {
    wireApi: 'responses',
    normalizedBaseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
    effort: 'max',
  });
  assert.equal(oaiRespBody.reasoning?.effort, 'xhigh');

  const mmBody = {};
  applyThinkingParams(mmBody, {
    wireApi: 'chat',
    normalizedBaseUrl: 'https://api.minimax.io/v1',
    model: 'MiniMax-M2.7',
    effort: 'max',
  });
  assert.equal(mmBody.reasoning_effort, 'max');

  // HTTP 200 top-level error envelope classifies as QUOTA_EXHAUSTED (not empty/HTTP_200_TERMINAL)
  const err200 = await runHttpTask({
    baseUrl: 'https://relay.example.com/v1',
    wireApi: 'chat',
    model: 'gpt-5',
    apiKey: 'sk-test-1234567890',
    prompt: 'plan',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: 'insufficient_quota: out of balance' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(err200.ok, false);
  assert.equal(err200.code, undefined);
  assert.equal(classifyFailure({ status: err200.status, stderr: err200.stderr, message: err200.error }).kind, FAILURE_KINDS.QUOTA_EXHAUSTED);

  // HTTP 200 Gemini SAFETY finishReason returns HTTP_200_TERMINAL -> skipSlotOnly without penalizing key
  const gemSafety = await runHttpTask({
    baseUrl: 'https://generativelanguage.googleapis.com',
    wireApi: 'gemini',
    model: 'gemini-3-flash',
    apiKey: 'AIzaTest1234567890123456789012345',
    prompt: 'plan',
    fetchImpl: async () =>
      new Response(JSON.stringify({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(gemSafety.ok, false);
  assert.equal(gemSafety.code, 'HTTP_200_TERMINAL');
  const gemClass = classifyFailure({ status: gemSafety.status, code: gemSafety.code, message: gemSafety.error });
  assert.equal(gemClass.skipSlotOnly, true);
  assert.equal(gemClass.penalizeKey, false);

  // Non-OK >200-char body retains keyword past byte 200 in stderr for failure classification
  const longPad = 'x'.repeat(260);
  const long400 = await runHttpTask({
    baseUrl: 'https://relay.example.com/v1',
    wireApi: 'chat',
    model: 'gpt-5',
    apiKey: 'sk-test-1234567890',
    prompt: 'plan',
    fetchImpl: async () =>
      new Response(JSON.stringify({ detail: `${longPad} context_length_exceeded` }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.ok(long400.error.length <= 205);
  assert.ok(long400.stderr.includes('context_length_exceeded'));

  // Aborting while reading a hanging response body resolves quickly as aborted
  const bodyAc = new AbortController();
  const hangingStream = new ReadableStream({
    start() {
      setTimeout(() => bodyAc.abort(), 40);
    },
  });
  const abortRes = await runHttpTask({
    baseUrl: 'https://relay.example.com/v1',
    wireApi: 'chat',
    model: 'gpt-5',
    apiKey: 'sk-test-1234567890',
    prompt: 'plan',
    signal: bodyAc.signal,
    fetchImpl: async () => new Response(hangingStream, { status: 200 }),
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.code, 'ABORT_ERR');
});

test('P1-B (dsh/opencode/agy): transient error recovery, numeric error code stringify, and agy Stage 2/3 sandbox fallback', async () => {
  // DSH: recovered final clears transient error; numeric error code becomes string
  const dshRecovered = parseDshOutput(
    [
      JSON.stringify({ type: 'error', error: { code: 429 } }),
      JSON.stringify({ type: 'final', message: 'Recovered DSH plan' }),
    ].join('\n'),
  );
  assert.equal(dshRecovered.error, '');
  assert.equal(dshRecovered.text, 'Recovered DSH plan');

  const dshNumErr = parseDshOutput(JSON.stringify({ type: 'error', error: { code: 429 } }));
  assert.equal(dshNumErr.error, '429');

  // OpenCode: recovered clean assistant text clears transient error; error event text is not mixed into assistant parts
  const ocRecovered = extractOpencodeOutput(
    [
      JSON.stringify({ type: 'error', text: 'transient retryable error' }),
      JSON.stringify({ type: 'text', part: { type: 'text', text: 'Clean OpenCode answer' } }),
    ].join('\n'),
  );
  assert.equal(ocRecovered.error, '');
  assert.equal(ocRecovered.text, 'Clean OpenCode answer');

  // AGY: Stage 2 retries without --sandbox when --sandbox fails; Stage 3 exit-0 JSON error falls back to accept-edits
  const dir = await mkdtemp(join(tmpdir(), 'ms-p1b-agy-'));
  try {
    const mockAgyStage2 = join(dir, 'mock-agy-s2.mjs');
    await writeFile(
      mockAgyStage2,
      `if (process.argv.includes('--sandbox')) {
  console.error('sandbox unavailable: bubblewrap failed');
  process.exit(1);
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Plan without sandbox OK' } }));\n`,
      'utf8',
    );
    const s2 = await runAgyTask({
      executable: mockAgyStage2,
      prompt: 'plan',
      workspacePath: dir,
      stage: 'plan',
      timeoutSec: 60,
    });
    assert.equal(s2.ok, true);
    assert.equal(s2.output, 'Plan without sandbox OK');

    const mockAgyStage3 = join(dir, 'mock-agy-s3.mjs');
    await writeFile(
      mockAgyStage3,
      `const modeIdx = process.argv.indexOf('--mode');
const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : '';
if (mode === 'auto') {
  // Exit 0 with structured JSON error event
  console.log(JSON.stringify({ event: 'error', error: 'sandbox unavailable on host' }));
  process.exit(0);
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Stage3 mode=' + mode } }));\n`,
      'utf8',
    );
    const s3 = await runAgyTask({
      executable: mockAgyStage3,
      prompt: 'implement',
      workspacePath: dir,
      stage: 'implement',
      timeoutSec: 60,
    });
    assert.equal(s3.ok, true);
    assert.equal(s3.output, 'Stage3 mode=accept-edits');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- P1-C Tests (CLI Manager, Store, Catalog, Logger, Balance/Quotas, Updater, Zip) ----

import { AgyQuotaCache, matchQuotaGroup, parseAgyUsageJson } from '../src/server/agy-quota.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import {
  checkDshNodeVersionWarning,
  extractSemver,
  planCliInstall,
  resolveNpmExecution,
} from '../src/server/cli-manager.mjs';
import { normalizeLoggingConfig, PluginLogger } from '../src/server/logger.mjs';
import { OpencodeQuotaCache } from '../src/server/opencode-quota.mjs';
import { normalizeMaxParallel } from '../src/server/store.mjs';
import { isAllowedGithubUrl, parseGithubRepo, PluginUpdater } from '../src/server/updater.mjs';
import { createZipBuffer, extractZipBuffer } from '../src/server/zip-util.mjs';

test('P1-C (cli-manager): resolveNpmExecution uses sibling node, planCliInstall protects custom agy, dsh warns on Node 23.x, extractSemver trims trailing dot', async () => {
  assert.equal(extractSemver('v1.2.3-beta.'), '1.2.3-beta');
  assert.ok(checkDshNodeVersionWarning('23.5.0'), 'Node 23.x should trigger warning for dsh');
  assert.equal(checkDshNodeVersionWarning('24.1.0'), null);

  const dir = await mkdtemp(join(tmpdir(), 'ms-p1c-cli-'));
  try {
    const extPrefix = join(dir, 'user-node');
    const extBin = join(extPrefix, 'bin');
    const extNpmBin = join(extPrefix, 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(extBin, { recursive: true });
    await mkdir(extNpmBin, { recursive: true });
    const siblingNode = join(extBin, process.platform === 'win32' ? 'node.exe' : 'node');
    const extNpmCli = join(extNpmBin, 'npm-cli.js');
    await writeFile(siblingNode, '#!/bin/sh\n', { encoding: 'utf8', mode: 0o755 });
    await writeFile(extNpmCli, '// npm\n', 'utf8');

    const resolved = resolveNpmExecution(
      { executable: extNpmCli, viaNode: true },
      ['install', '-g', '@openai/codex@latest'],
      { PATH: '/usr/bin' },
      { execPath: '/bundled/antigravity/node' },
    );
    assert.equal(resolved.executable, siblingNode);
    assert.equal(resolved.args[0], extNpmCli);
    assert.ok(resolved.env.PATH.includes(extBin));

    // M20: custom-located agy must NOT silently overwrite ~/.local/bin/agy
    const customAgyPlan = planCliInstall('agy', {
      located: { source: 'custom', displayPath: '/opt/custom/bin/agy' },
      home: dir,
      platform: 'linux',
      brewExecutable: null,
    });
    assert.equal(customAgyPlan.mode, 'manual');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-C (store/catalog/logger): in-process lock serialization, key validation, finite cooldowns, null coercion, claude chat wireApi, logger stats/clear', async () => {
  // M14: null / '' / false do not coerce to 0
  assert.equal(normalizeMaxParallel(null, 3), 3);
  assert.equal(normalizeMaxParallel('', 3), 3);
  assert.equal(normalizeMaxParallel(false, 3), 3);
  assert.equal(normalizeLoggingConfig({ retentionHours: null }).retentionHours, 72);
  assert.equal(normalizeLoggingConfig({ retentionHours: '' }).retentionHours, 72);
  assert.equal(normalizeLoggingConfig({ retentionHours: false }).retentionHours, 72);

  // M15: fetchHttpModels respects explicit wireApi='chat' even when providerId='claude'
  let seenHeaders = null;
  let seenUrl = '';
  const catRes = await fetchHttpModels({
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-relay-12345678',
    wireApi: 'chat',
    providerId: 'claude',
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-5' }] }), { status: 200 });
    },
  });
  assert.equal(catRes.ok, true);
  assert.equal(seenUrl, 'https://relay.example.com/v1/models');
  assert.equal(seenHeaders.Authorization, 'Bearer sk-relay-12345678');
  assert.equal(seenHeaders['x-api-key'], undefined);

  const dir = await mkdtemp(join(tmpdir(), 'ms-p1c-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const prov = await store.addProvider({ templateId: 'openai', name: 'P1C-Store' });

    // M12: concurrent _withCrossProcessLock calls strictly serialize across fn() body
    let activeCount = 0;
    let maxActive = 0;
    await Promise.all([
      store._withCrossProcessLock(async () => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        await new Promise((r) => setTimeout(r, 30));
        activeCount--;
      }),
      store._withCrossProcessLock(async () => {
        activeCount++;
        maxActive = Math.max(maxActive, activeCount);
        await new Promise((r) => setTimeout(r, 30));
        activeCount--;
      }),
    ]);
    assert.equal(maxActive, 1, 'In-process lock queue must serialize fn() bodies');

    // M13: addKey rejects whitespace/control chars; bulkImportKeys skips comments & long labels work
    await assert.rejects(() => store.addKey(prov.id, { label: 'Bad', secret: 'sk-has space-1234' }));
    const bulk = await store.bulkImportKeys(
      prov.id,
      [
        '# comment line',
        '// another comment',
        'Very Long Enterprise Label Exceeding Forty Characters Easily | sk-valid-bulk-key-0001',
        'Bad Line With Spaces | sk-bad space 0002',
      ].join('\n'),
    );
    assert.equal(bulk.addedCount, 1);
    assert.equal(bulk.skippedCount, 3);

    // M13: setProviderCooldown with cooldownMs=0 and invalid resetAt produces finite expiry, not infinite lock
    store.setProviderCooldown(prov.id, { cooldownMs: 0, resetAt: 'not-a-date', reason: 'test' });
    const cd = store.getProviderCooldown(prov.id);
    assert.ok(cd && Number.isFinite(Date.parse(cd.until)));
    assert.equal(store.getProviderCooldown(prov.id, Date.parse(cd.until) + 1000), null);

    // M16: logger clearLogs serializes cleanly and _pruneExpiredFiles increments statsVersion
    const logDir = join(dir, 'logs');
    const logger = new PluginLogger({ defaultDir: logDir, config: { enabled: true, level: 'info', retentionHours: 1 } });
    logger.info('plugin', 'test', 'msg1');
    await logger.flush();
    const oldLog = join(logDir, 'model-scheduler-2020-01-01.jsonl');
    await writeFile(oldLog, '{"ts":"2020-01-01T00:00:00Z"}\n', 'utf8');
    const { utimes } = await import('node:fs/promises');
    const ancient = new Date('2020-01-01T00:00:00Z');
    await utimes(oldLog, ancient, ancient);
    const vBefore = logger.getStatsVersion();
    const pruned = await logger.rotateAndPrune(Date.now());
    assert.ok(pruned >= 1);
    assert.ok(logger.getStatsVersion() > vBefore);
    const cleared = await logger.clearLogs();
    assert.ok(cleared.deletedCount >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-C (balance/quotas): clear() wipes agy/opencode, % balances average, MiniMax non-zero base_resp, SSRF origin block, agy/opencode caches', async () => {
  // SSRF metadata blocked in balance queries
  const ssrfRes = await queryKeyBalance({
    providerId: 'custom',
    templateId: 'custom',
    baseUrl: 'http://169.254.169.254/latest',
    apiKey: 'sk-test-12345678',
    fetchImpl: async () => {
      throw new Error('must not fetch metadata IP');
    },
  });
  assert.equal(ssrfRes.ok, false);
  assert.equal(ssrfRes.errorCode, 'no_url');

  // MiniMax HTTP 200 base_resp.status_code !== 0 tries fallback and returns auth_failed / query_failed (NOT unsupported)
  let mmPaths = [];
  const mmErr = await queryKeyBalance({
    providerId: 'minimax-token-plan',
    templateId: 'minimax-token-plan',
    baseUrl: 'https://api.minimaxi.com/anthropic',
    apiKey: 'sk-cp-12345678',
    fetchImpl: async (url) => {
      mmPaths.push(new URL(url).pathname);
      return new Response(JSON.stringify({ base_resp: { status_code: 1004, status_msg: 'invalid api key' } }), {
        status: 200,
      });
    },
  });
  assert.equal(mmPaths.length, 2, 'Should try both MiniMax endpoints before failing');
  assert.equal(mmErr.errorCode, 'auth_failed');

  // Multi-key percentage balances average (never sum >100%) & clear() wipes agy/opencode snapshots
  const balCache = new ProviderBalanceCache();
  balCache.setAgyQuotaSnapshot({ ok: true, groups: [] });
  balCache.setOpencodeQuotaSnapshot({ ok: true, windows: [] });
  const pctAgg = await balCache.refreshProvider({
    provider: { id: 'kimi-coding', name: 'Kimi Coding', templateId: 'kimi-coding' },
    baseUrl: 'https://api.kimi.com/coding',
    keyEntries: [
      { id: 'k1', label: 'K1', secret: 'sk-kimi-1', enabled: true },
      { id: 'k2', label: 'K2', secret: 'sk-kimi-2', enabled: true },
    ],
    fetchImpl: async (_url, init) => {
      const rem = init.headers.Authorization.includes('kimi-1') ? 80 : 60;
      return new Response(JSON.stringify({ usage: { limit: 100, used: 100 - rem, remaining: rem } }), { status: 200 });
    },
  });
  assert.equal(pctAgg.ok, true);
  assert.equal(pctAgg.summary.currency, '%');
  assert.equal(pctAgg.summary.remaining, 70);
  assert.equal(pctAgg.summary.total, 100);
  assert.equal(pctAgg.summary.remainingPercent, 70);

  balCache.clear();
  assert.equal(balCache.getAgyQuotaSnapshot(), null);
  assert.equal(balCache.getOpencodeQuotaSnapshot(), null);

  // AGY quota: TSV header row skipped; non-Gemini *-pro not misrouted to Gemini Pro; transient error preserves overageEnabled & gemini_api_key
  const tsvGroups = parseAgyUsageJson(
    JSON.stringify({ response: 'Model Group\tWindow\tRemaining\tReset\nGemini Pro\t5h\t80%\t\n' }),
  );
  assert.equal(tsvGroups.length, 1);
  assert.equal(tsvGroups[0].group, 'Gemini Pro');

  const mixedGroups = [
    { group: 'Claude & GPT', minRemainingPercent: 90, windows: [] },
    { group: 'Gemini Pro', minRemainingPercent: 10, windows: [] },
  ];
  assert.equal(matchQuotaGroup(mixedGroups, ''), null);
  assert.equal(matchQuotaGroup(mixedGroups, 'o3-pro')?.group, 'Claude & GPT');

  let agyFail = false;
  const agyCache = new AgyQuotaCache(async () => {
    if (agyFail) return { ok: false, groups: [], overageEnabled: false, authMode: 'account', error: 'timeout' };
    return {
      ok: true,
      groups: [{ group: 'Gemini Pro', minRemainingPercent: 50, windows: [] }],
      overageEnabled: true,
      authMode: 'account',
    };
  });
  await agyCache.getQuota({ forceRefresh: true });
  agyFail = true;
  const afterFail = await agyCache.getQuota({ forceRefresh: true });
  assert.equal(afterFail.ok, true);
  assert.equal(afterFail.overageEnabled, true);

  // OpenCode quota: transient failure preserves true cachedAt instead of shifting it backward
  let ocCalls = 0;
  const ocCache = new OpencodeQuotaCache(async () => {
    ocCalls++;
    if (ocCalls === 1) return { ok: true, windows: [{ id: 'rolling', remainingPercent: 80 }], fetchedAt: new Date(100_000).toISOString() };
    return { ok: false, errorCode: 'network_error', error: 'ECONNRESET' };
  });
  await ocCache.getQuota({ ttlSec: 180, now: 100_000 });
  await ocCache.getQuota({ ttlSec: 180, now: 300_000 });
  assert.equal(ocCache.cachedAt, 100_000);
  assert.equal(ocCache.nextRetryAtMs, 320_000);
});

test('P1-C (updater & zip-util): repo/URL validation, readonly pluginRoot fails clearly (not marketplace), zip rejects ./ and Windows reserved names', async () => {
  assert.equal(parseGithubRepo('../evil'), null);
  assert.equal(parseGithubRepo('owner/..'), null);
  assert.equal(parseGithubRepo('./repo'), null);
  assert.equal(isAllowedGithubUrl('https://user:pass@github.com/a/b'), false);
  assert.equal(isAllowedGithubUrl('https://github.com:8443/a/b'), false);
  assert.equal(isAllowedGithubUrl('https://github.com/EncoTime/Model_Scheduler'), true);

  // Readonly pluginRoot check() & startUpdate() report readonly failure instead of faking marketplace_managed / succeeded
  const dir = await mkdtemp(join(tmpdir(), 'ms-p1c-updater-'));
  const roRoot = join(dir, 'ro-plugin');
  try {
    const { chmod } = await import('node:fs/promises');
    await mkdir(roRoot, { recursive: true });
    if (process.platform !== 'win32') await chmod(roRoot, 0o555);
    const updater = new PluginUpdater({
      currentVersion: '1.3.1',
      pluginRoot: roRoot,
      store: { dataDir: join(dir, 'data'), config: { updater: {} } },
      listPluginsImpl: async () => [],
    });
    updater.installChannel = { managed: true, mode: 'readonly', source: 'readonly-plugin-root', resolvedVia: 'readonly-root' };
    updater._channelResolved = true;
    const chk = await updater.check();
    assert.equal(chk.lastCheck.ok, false);
    assert.equal(chk.lastCheck.status, 'readonly_root');
    const upd = updater.startUpdate();
    assert.equal(upd.job.state, 'failed');

    // zip-util rejects "./" and Windows reserved device names (CON, NUL.txt)
    const dotSlashZip = createZipBuffer([{ name: './', isDir: true, data: Buffer.alloc(0) }]);
    await assert.rejects(() => extractZipBuffer(dotSlashZip, join(dir, 'out1')), /traversal/iu);

    const reservedZip = createZipBuffer([{ name: 'server/NUL.txt', data: Buffer.from('x') }]);
    await assert.rejects(() => extractZipBuffer(reservedZip, join(dir, 'out2')), /reserved Windows device/iu);
  } finally {
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      await chmod(roRoot, 0o755).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- P2 Tests (Frontend UI, i18n, Run Groups, Cooldown Ring, CSS, app.js Wiring) ----

import { readFile } from 'node:fs/promises';
import {
  formatQuotaWindowI18n,
  formatResetCountdownI18n,
  t as translateKey,
  translateServerMessage,
} from '../src/ui/i18n.js';
import { getCooldownRingState, renderCooldownRingSvg } from '../src/ui/refresh-cooldown.js';
import { groupRunsIntoTasks } from '../src/ui/run-groups.js';

test('P2 (run-groups & refresh-cooldown): activity-ordered status, malformed date fallback, unique legacy keys, finite cooldown ring', () => {
  // Parallel sibling that starts earlier but finishes later with failed status wins group & task status
  const groups = groupRunsIntoTasks([
    {
      id: 'run-a',
      conversationId: 'conv-par',
      stage: 'implement',
      status: 'failed',
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:05:00.000Z',
      taskTitle: 'Parallel Work',
    },
    {
      id: 'run-b',
      conversationId: 'conv-par',
      stage: 'implement',
      status: 'succeeded',
      startedAt: '2026-04-01T10:01:00.000Z',
      completedAt: '2026-04-01T10:02:00.000Z',
      taskTitle: 'Parallel Work',
    },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].status, 'failed');
  assert.equal(groups[0].tasks[0].status, 'failed');

  // Malformed primary startedAt falls back cleanly to valid completedAt
  const fallbackGroups = groupRunsIntoTasks([
    {
      id: 'run-bad-start',
      stage: 'plan',
      status: 'succeeded',
      startedAt: 'not-a-valid-iso',
      completedAt: '2026-04-01T12:00:00.000Z',
    },
  ]);
  assert.equal(fallbackGroups[0].latestAt, '2026-04-01T12:00:00.000Z');

  // ID-less legacy runs with identical timestamps receive distinct non-empty keys
  const legacyGroups = groupRunsIntoTasks([
    { stage: 'plan', status: 'succeeded', hostSurface: 'app', startedAt: '2026-04-01T08:00:00.000Z', taskTitle: 'Task A' },
    { stage: 'plan', status: 'succeeded', hostSurface: 'app', startedAt: '2026-04-01T08:00:00.000Z', taskTitle: 'Task B' },
  ]);
  assert.equal(legacyGroups.length, 2);
  assert.ok(legacyGroups[0].key && legacyGroups[1].key);
  assert.notEqual(legacyGroups[0].key, legacyGroups[1].key);
  assert.notEqual(legacyGroups[0].tasks[0].key, legacyGroups[1].tasks[0].key);

  // Cooldown ring guards against NaN / 0 / negative values
  for (const [rem, total] of [
    [NaN, 10_000],
    [5_000, 0],
    [5_000, -100],
    ['bad', 'bad'],
  ]) {
    const state = getCooldownRingState(rem, total);
    assert.equal(Number.isFinite(state.dashOffset), true);
    assert.equal(Number.isFinite(state.ratio), true);
    const svg = renderCooldownRingSvg(rem, total);
    assert.ok(!svg.includes('NaN'), `Cooldown SVG emitted NaN: ${svg}`);
  }
});

test('P2 (i18n): single-pass t(), prototype key guard, word-bounded quota windows, invalid reset date, full server message translation', () => {
  // Single-pass t() must NOT recursively expand placeholder syntax inside variable values
  const singlePass = translateKey('en', 'toastImportOkWithWarnings', { count: '{details}', details: 'REAL_VAL' });
  assert.ok(singlePass.includes('{details}'));
  assert.ok(singlePass.includes('REAL_VAL'));

  // Prototype keys do not return Object.prototype methods
  assert.equal(translateKey('en', 'toString'), 'toString');
  assert.equal(translateKey('constructor', 'tabRouting'), translateKey('zh', 'tabRouting'));

  // Word-bounded quota windows avoid corrupting unrelated words like "Monday" or "25h"
  assert.equal(formatQuotaWindowI18n('en', 'Monday'), 'Monday');
  assert.equal(formatQuotaWindowI18n('en', '25h'), '25h');
  assert.equal(formatQuotaWindowI18n('zh', '5h'), '5 小时额度');

  // Invalid reset ISO returns empty string instead of NaN countdown
  assert.equal(formatResetCountdownI18n('en', 'not-a-date'), '');

  // translateServerMessage handles multiple (临时指定) and new updater messages cleanly
  const multiTemp = translateServerMessage('en', 'Slot A (临时指定) / Slot B (临时指定)');
  assert.ok(!multiTemp.includes('临时指定'), `Expected all (临时指定) replaced: ${multiTemp}`);
  for (const zhMsg of [
    '插件安装目录当前为只读状态，无法在控制台内自动更新，请检查权限或手动替换插件目录。',
    'Another update is already running. Please try again shortly.',
    '提示：更新后同步自定义触发词失败（EACCES），请在“触发词”页重新保存一次。',
  ]) {
    const translated = translateServerMessage('en', zhMsg);
    assert.ok(!/[\u4e00-\u9fff]/u.test(translated), `Untranslated Chinese remained in: ${translated}`);
  }
});

test('P2 (app.js & styles.css): active-run lock coverage, pointer-drag cleanup, H14 click-swallow guard, configWriteSkipped handling, CSS fixes', async () => {
  const [appSrc, cssSrc] = await Promise.all([
    readUiAppSource(),
    readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8'),
  ]);

  // Active-run lock covers CLI tab, uninstall, custom path, and hot-update apply
  assert.match(appSrc, /LOCKED_CONFIG_TABS\s*=\s*new Set\(\[[^\]]*'clis'/u);
  assert.match(appSrc, /runMutation\(btn,\s*fn,\s*\{\s*configLockedAction\s*=\s*false\s*\}/u);
  assert.match(appSrc, /callTool\('app_cli_uninstall'[\s\S]{0,650}configLockedAction:\s*true/u);
  assert.match(appSrc, /callTool\('app_cli_set_path'[\s\S]{0,400}configLockedAction:\s*true/u);
  assert.match(appSrc, /callTool\('app_apply_update'[\s\S]{0,360}configLockedAction:\s*true/u);
  assert.match(appSrc, /configLockedAction:\s*action\s*!==\s*'test'/u);

  // Read-only fetch_models / test_key respect configWriteSkipped
  assert.match(appSrc, /res\.config\s*&&\s*!res\.configWriteSkipped/u);

  // H14 focusout click-swallow guard & pointer drag cleanup
  assert.match(appSrc, /lastPanelActionPointerDownAt/u);
  assert.match(appSrc, /activePointerDragCleanup/u);

  // H16 per-quota sequence counters & H1 PAYG opencode UI clamp
  assert.match(appSrc, /providerQuotaReqSeq/u);
  assert.match(appSrc, /agyQuotaReqSeq/u);
  assert.match(appSrc, /opencodeQuotaReqSeq/u);

  // Styles: topbar-actions flex layout, focus scoping, mobile overlay horizontal scrollbar restore
  assert.match(cssSrc, /\.topbar-actions\s*\{[^}]*display:\s*flex/u);
  assert.match(cssSrc, /\.runs-task-list\.runs-overlay-scroll\s*\{[^}]*scrollbar-width:\s*thin/u);
});

// ---- M1 & M2 Boundary Tightening Tests ----

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readUiAppSource } from './helpers/ui-source.mjs';

test('M1 & M2: MODEL_SCHEDULER_DISABLE_HOOKS decouples hook bypass from MODEL_SCHEDULER_NO_SKILL_SYNC, and code-implementer.md enforces inheritMcp + minimal tools allowlist', async () => {
  const hookScript = fileURLToPath(new URL('../plugin/scripts/trigger-hook.mjs', import.meta.url));
  const codeImplPath = fileURLToPath(new URL('../plugin/agents/code-implementer.md', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'ms-m1-m2-'));
  try {
    const ws = join(dir, 'ws');
    const dataGlobal = join(dir, 'data-global');
    const dataKw = join(dir, 'data-kw');
    const fakePluginRoot = join(dir, 'plugin-root');
    await mkdir(ws, { recursive: true });
    await mkdir(dataGlobal, { recursive: true });
    await mkdir(dataKw, { recursive: true });
    await mkdir(join(fakePluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });

    await writeFile(
      join(dataGlobal, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        providers: { codex: { id: 'codex', enabled: true } },
        routing: { implement: [{ id: 's1', providerId: 'codex', enabled: true }] },
      }),
      'utf8',
    );
    await writeFile(
      join(dataKw, 'config.json'),
      JSON.stringify({
        triggerMode: 'keywords',
        orchestratorYield: { keywords: false, global: true },
        triggers: [
          { id: 'default', phrase: 'Model Scheduler', enabled: true, builtin: true },
          { id: 'c1', phrase: '使用ms', enabled: true },
        ],
      }),
      'utf8',
    );
    await writeFile(
      join(fakePluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'),
      '---\nname: tri-model-workflow\ndescription: "Trigger ONLY when message contains \\"Model Scheduler\\"."\n---\n',
      'utf8',
    );

    const runHook = (envExtra, input) => {
      const env = { ...process.env, ...envExtra };
      for (const k of ['MODEL_SCHEDULER_DEPTH', 'MODEL_SCHEDULER_DISABLE_HOOKS', 'MODEL_SCHEDULER_NO_SKILL_SYNC', 'MODEL_SCHEDULER_DATA_DIR', 'PLUGIN_DATA']) {
        if (!(k in envExtra)) delete env[k];
      }
      return spawnSync(process.execPath, [hookScript], { env, encoding: 'utf8', input, timeout: 5000 });
    };

    const transcriptPath = join(dir, 'transcript.jsonl');
    await writeFile(transcriptPath, `${JSON.stringify({ type: 'USER_INPUT', content: 'Please edit app.js' })}\n`, 'utf8');

    const preToolPayload = JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { name: 'edit_file', args: { Path: join(ws, 'app.js') } },
      workspaces: [ws],
      cwd: ws,
      transcriptPath,
    });

    // MODEL_SCHEDULER_NO_SKILL_SYNC=1 alone does NOT disable Global SessionStart, Keyword custom fallback, or PreToolUse
    const globalNoSync = runHook({ PLUGIN_DATA: dataGlobal, MODEL_SCHEDULER_NO_SKILL_SYNC: '1' }, JSON.stringify({ hookEventName: 'SessionStart' }));
    assert.equal(globalNoSync.status, 0);
    assert.match(globalNoSync.stdout, /Model Scheduler Global Mode is active/u);

    const kwNoSync = runHook({ PLUGIN_DATA: dataKw, PLUGIN_ROOT: fakePluginRoot, MODEL_SCHEDULER_NO_SKILL_SYNC: '1' }, JSON.stringify({ hookEventName: 'SessionStart' }));
    assert.equal(kwNoSync.status, 0);
    assert.match(kwNoSync.stdout, /使用ms/u);
    assert.match(kwNoSync.stdout, /Do not yield/u);

    const preNoSync = runHook({ PLUGIN_DATA: dataGlobal, MODEL_SCHEDULER_NO_SKILL_SYNC: '1' }, preToolPayload);
    assert.equal(preNoSync.status, 0);
    assert.equal(JSON.parse(preNoSync.stdout).decision, 'deny');

    // MODEL_SCHEDULER_DISABLE_HOOKS=1 disables all hook outputs cleanly
    for (const [envObj, payload] of [
      [{ PLUGIN_DATA: dataGlobal, MODEL_SCHEDULER_DISABLE_HOOKS: '1' }, JSON.stringify({ hookEventName: 'SessionStart' })],
      [{ PLUGIN_DATA: dataKw, PLUGIN_ROOT: fakePluginRoot, MODEL_SCHEDULER_DISABLE_HOOKS: '1' }, JSON.stringify({ hookEventName: 'SessionStart' })],
      [{ PLUGIN_DATA: dataGlobal, MODEL_SCHEDULER_DISABLE_HOOKS: '1' }, preToolPayload],
    ]) {
      const res = runHook(envObj, payload);
      assert.equal(res.status, 0);
      assert.equal(res.stdout, '{}\n');
    }

    // M2: code-implementer.md matches detail-planner.md minimal allowlist and forbids direct edits
    const md = await readFile(codeImplPath, 'utf8');
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(md);
    assert.ok(fmMatch, 'code-implementer.md must have YAML frontmatter');
    const fm = fmMatch[1];
    assert.match(fm, /^inheritMcp:\s*true\s*$/mu);
    assert.match(fm, /^tools:\s*$/mu);
    assert.match(fm, /^\s*-\s*read_file\s*$/mu);
    assert.match(fm, /^\s*-\s*call_mcp_tool\s*$/mu);
    assert.match(fm, /^\s*-\s*send_message\s*$/mu);
    for (const forbidden of ['edit_file', 'write_file', 'run_command']) {
      assert.equal(new RegExp(`^\\s*-\\s*${forbidden}\\s*$`, 'mu').test(fm), false, `code-implementer must not allow ${forbidden}`);
    }
    assert.equal(/unless explicitly asked by the parent/iu.test(md), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
