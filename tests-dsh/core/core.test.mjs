import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  DEFAULT_GIT_INDEX_URL,
  DEFAULT_HTTPS_INDEX_URL,
  MAX_INLINE_ICON_BYTES,
  validateMarketIndex,
} from '../../adapters/dsh/scripts/build-market-index.mjs';

import {
  DEFAULT_BALANCE_TTL_SEC,
  ProviderBalanceCache,
} from '#core/balance.mjs';
import {
  DshQuotaCache,
  fetchDshAccountQuota,
  mergeAccountWallets,
  parseDecimalWalletAmount,
} from '#dsh/dsh-quota.mjs';
import { DSH_PROVIDER_TEMPLATES as PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import {
  buildUpgradeCommands,
  classifyInstallFailure,
  classifyInstallSpec,
  compareSemver,
  findInstall,
  parseGithubRepo,
  parseSha256Sums,
  releaseAgeRefusal,
  ReleaseChecker,
  resolvePnpm,
} from '#dsh/release-check.mjs';
import { resolveSubscriptionCliId, getPreferredCliCandidates } from '#core/router.mjs';
import { buildDshPatchYaml } from '#core/runners/dsh-runner.mjs';
import { BACKUP_FORMAT, SchedulerStore } from '#dsh/store.mjs';
import { buildWorkflowPromptText, buildWorkflowSkillContent } from '#dsh/triggers.mjs';

test('default config uses built-in DeepSeek Harness (dsh) with no Orchestrator yield fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-dsh-store-'));
  try {
    const store = new SchedulerStore(dir, { hostSurface: 'desktop' });
    await store.init();
    const cfg = store.getConfig();
    assert.equal(cfg.providers.dsh.builtin, true);
    assert.equal(cfg.providers.dsh.cli, 'dsh');
    assert.equal(cfg.providers.dsh.kind, 'subscription');
    assert.equal(cfg.providers.agy, undefined);
    assert.equal(cfg.planModeYield, undefined);
    assert.equal(cfg.orchestratorYield, undefined);
    assert.equal(cfg.yieldToOrchestrator, undefined);
    assert.equal(cfg.routing.plan[0].providerId, 'dsh');
    assert.equal(cfg.routing.implement[0].providerId, 'dsh');

    // Built-in dsh rejects API key storage and cannot be deleted
    await assert.rejects(() => store.addKey('dsh', { label: 'bad', secret: 'sk-test1234567890' }));
    await assert.rejects(() => store.deleteProvider('dsh'), /内置 DeepSeek Harness 渠道不可删除/u);

    // Optional Antigravity template can be added once and also rejects API keys
    assert.ok(PROVIDER_TEMPLATES.some((t) => t.id === 'agy' && t.kind === 'subscription'));
    const addedAgy = await store.addProvider({ templateId: 'agy' });
    assert.equal(addedAgy.cli, 'agy');
    assert.equal(addedAgy.kind, 'subscription');
    await assert.rejects(() => store.addKey(addedAgy.id, { label: 'bad', secret: 'sk-test1234567890' }));
    await assert.rejects(() => store.addProvider({ templateId: 'agy' }));

    // Backup format & version gate (also strips legacy planModeYield silently)
    const backup = store.exportSafeConfig('0.1.0');
    assert.equal(backup.format, BACKUP_FORMAT);
    assert.equal(backup.format, 'model-scheduler-dsh-backup');
    const higher = structuredClone(backup);
    higher.pluginVersion = '9.9.9';
    await assert.rejects(() => store.importSafeConfig(higher, { currentPluginVersion: '0.1.0' }));
    const legacy = structuredClone(backup);
    legacy.config.planModeYield = { keywords: false, global: false };
    legacy.config.orchestratorYield = { keywords: false, global: false };
    const imported = await store.importSafeConfig(legacy, { currentPluginVersion: '0.1.0' });
    assert.equal(imported.planModeYield, undefined);
    assert.equal(imported.orchestratorYield, undefined);

    // Host language preference persists cleanly
    await store.updateUiLanguage('host');
    assert.equal(store.getConfig().uiLanguage, 'host');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dsh-runner enables host login credentials/account when useHostLogin is true', () => {
  const hostYaml = buildDshPatchYaml({ model: 'deepseek-flash', effort: 'high', useHostLogin: true });
  assert.match(hostYaml, /- id: credentials\n\s+disabled: false/u);
  assert.match(hostYaml, /- id: deepseek-account\n\s+disabled: false/u);
  assert.doesNotMatch(hostYaml, /maxTokens:/u);

  const paygYaml = buildDshPatchYaml({ model: 'custom-model', baseUrl: 'https://relay.example.com/v1', useHostLogin: false });
  assert.doesNotMatch(paygYaml, /- id: credentials/u);
  assert.match(paygYaml, /maxTokens: 65536/u);
});

test('router resolves dsh, agy, and opencode subscription CLIs distinctly', () => {
  assert.equal(resolveSubscriptionCliId({ cli: 'dsh' }), 'dsh');
  assert.equal(resolveSubscriptionCliId({ cli: 'opencode' }), 'opencode');
  assert.equal(resolveSubscriptionCliId({ cli: 'agy' }), 'agy');
  assert.deepEqual(getPreferredCliCandidates({ kind: 'subscription', cli: 'dsh' }), ['dsh']);
  assert.deepEqual(getPreferredCliCandidates({ kind: 'subscription', cli: 'agy' }), ['agy']);
  assert.deepEqual(getPreferredCliCandidates({ kind: 'subscription', cli: 'opencode' }), ['opencode']);
});

test('triggers build in-memory DSH skill & incremental prompt text cleanly', () => {
  const kwText = buildWorkflowPromptText({ triggerMode: 'keywords', triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true }] });
  assert.equal(kwText, '');
  const globalText = buildWorkflowPromptText({ triggerMode: 'global', triggers: [] });
  assert.match(globalText, /Global Mode Active/u);
  assert.doesNotMatch(globalText, /Plan Mode|Orchestrator/iu);
  const skillBody = buildWorkflowSkillContent({ triggerMode: 'keywords', triggers: [] });
  assert.match(skillBody, /run_detail_plan/u);
  assert.doesNotMatch(skillBody, /Plan Mode|Orchestrator/iu);
});

test('release-check parses repos, compares SemVer, and emits pnpm upgrade commands', () => {
  assert.equal(parseGithubRepo('https://github.com/EncoTime/Model_Scheduler.git'), 'EncoTime/Model_Scheduler');
  assert.equal(parseGithubRepo('../evil/repo'), '');
  assert.equal(compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(compareSemver('0.1.0-alpha.1', '0.1.0'), -1);
  const cmds = buildUpgradeCommands('0.2.0', 'web');
  assert.equal(cmds.npm, 'dsh plugin --profile web add dsh-model-scheduler@0.2.0');
  assert.equal(cmds.tarball, 'dsh plugin --profile web add ./dsh-model-scheduler-0.2.0.tgz');
});

test('ReleaseChecker.check parses 200 release JSON and 404 gracefully via fetchWithRetry', async () => {
  const mockStore = { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } };
  const checker200 = new ReleaseChecker({
    currentVersion: '0.1.0',
    store: mockStore,
    hostProfile: 'desktop',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.2.0',
          html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v0.2.0',
          published_at: '2026-12-27T00:00:00Z',
          body: 'Release notes',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const s200 = await checker200.check();
  assert.equal(s200.state, 'update_available');
  assert.equal(s200.hasUpdate, true);
  assert.equal(s200.latestVersion, '0.2.0');
  assert.equal(s200.upgradeCommands.npm, 'dsh plugin --profile desktop add dsh-model-scheduler@0.2.0');

  const checker404 = new ReleaseChecker({
    currentVersion: '0.1.0',
    store: mockStore,
    hostProfile: 'web',
    fetchImpl: async () => new Response('Not Found', { status: 404 }),
  });
  const s404 = await checker404.check();
  assert.equal(s404.state, 'up_to_date');
  assert.equal(s404.hasUpdate, false);
});

test('market/index.json conforms to DSH Plugin Market format 1 for HTTPS and git+https sources', async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const raw = await readFile(join(repoRoot, 'adapters', 'dsh', 'market', 'index.json'), 'utf8');
  const doc = JSON.parse(raw);

  assert.equal(validateMarketIndex(doc, DEFAULT_HTTPS_INDEX_URL).ok, true);
  assert.equal(validateMarketIndex(doc, DEFAULT_GIT_INDEX_URL).ok, true);
  assert.equal(doc.format, 1);
  assert.equal(doc.plugins.length, 1);
  assert.equal(doc.plugins[0].name, 'dsh-model-scheduler');
  assert.match(doc.plugins[0].versions[0].version, /^\d+\.\d+\.\d+/u);
  assert.equal(doc.plugins[0].versions[0].source.type, 'git');
  assert.match(doc.plugins[0].versions[0].source.commit, /^[0-9a-f]{40}$/u);

  const b64 = doc.plugins[0].icon.split(',')[1] || '';
  const decodedBytes = Buffer.from(b64, 'base64').byteLength;
  assert.ok(decodedBytes > 0 && decodedBytes <= MAX_INLINE_ICON_BYTES);
});

test('release-check classifies install specs, pnpm failures, release age, and checksums', () => {
  assert.equal(classifyInstallSpec('0.1.1'), 'npm');
  assert.equal(classifyInstallSpec('^0.1.0'), 'npm');
  assert.equal(classifyInstallSpec('git+https://github.com/EncoTime/Model_Scheduler.git#abc'), 'git');
  assert.equal(classifyInstallSpec('https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.1/dsh-model-scheduler-0.1.1.tgz'), 'tarball');
  assert.equal(classifyInstallSpec('link:../Model_Scheduler_DSH'), 'link');
  assert.equal(classifyInstallSpec('file:../local-dev'), 'link');
  assert.equal(classifyInstallSpec(''), 'unknown');

  const age = releaseAgeRefusal(
    'ERR_PNPM_NO_MATURE_MATCHING_VERSION dsh-model-scheduler@0.2.0 was published at 2026-12-27T10:00:00.000Z, within the minimumReleaseAge cutoff (2026-12-26T10:00:00.000Z)',
    Date.parse('2026-12-27T12:00:00.000Z'),
  );
  assert.ok(age);
  assert.equal(age.availableAt, Date.parse('2026-12-28T12:00:00.000Z'));

  assert.deepEqual(
    classifyInstallFailure('ERR_PNPM_FETCH_404 GET https://registry.npmmirror.com/dsh-model-scheduler/-/dsh-model-scheduler-0.2.0.tgz: Not Found - 404'),
    { reason: 'syncing', registry: 'registry.npmmirror.com' },
  );
  assert.deepEqual(
    classifyInstallFailure('ERR_PNPM_META_FETCH_FAIL GET https://registry.npmjs.org/dsh-model-scheduler: ECONNRESET'),
    { reason: 'unreachable', registry: 'registry.npmjs.org' },
  );
  assert.equal(classifyInstallFailure('unrelated failure'), undefined);

  const validHash = 'a'.repeat(64);
  assert.equal(parseSha256Sums(`${validHash}  dsh-model-scheduler-0.2.0.tgz\n`, 'dsh-model-scheduler-0.2.0.tgz'), validHash);
  assert.equal(parseSha256Sums(`${validHash}  other.tgz\n`, 'dsh-model-scheduler-0.2.0.tgz'), '');
});

test('findInstall and resolvePnpm detect DSH profile and bundled pnpm layouts', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ms-dsh-find-'));
  try {
    const profileDir = join(tmp, 'profiles', 'desktop');
    const pkgDir = join(profileDir, 'node_modules', 'dsh-model-scheduler');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-model-scheduler': 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.1/dsh-model-scheduler-0.1.1.tgz' },
    }));
    const manifestPath = join(pkgDir, 'package.json');
    await writeFile(manifestPath, JSON.stringify({ name: 'dsh-model-scheduler', version: '0.1.1' }));

    const found = await findInstall({ dshHome: tmp, ownPackageJsonUrl: pathToFileURL(manifestPath) });
    assert.equal(found.profile, 'desktop');
    assert.equal(found.kind, 'tarball');
    assert.equal(found.canAutoUpdate, true);

    // Mock DSH 0.4.x bundled pnpm layout
    const runtimeRoot = join(tmp, 'runtime');
    const pnpmBin = join(runtimeRoot, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
    const mockNode = join(runtimeRoot, 'cli', 'bin', 'node');
    await mkdir(dirname(pnpmBin), { recursive: true });
    await mkdir(dirname(mockNode), { recursive: true });
    await writeFile(pnpmBin, '// mock pnpm');
    await writeFile(mockNode, '// mock node');
    const resolved04 = resolvePnpm({ argv: [mockNode], execPath: mockNode, env: { PATH: '' } });
    assert.equal(resolved04.bundled, true);
    assert.equal(await realpath(resolved04.prefix[0]), await realpath(pnpmBin));

    // Mock DSH symlinked dsh on PATH
    const binDir = join(tmp, 'bin');
    await mkdir(binDir, { recursive: true });
    await symlink(mockNode, join(binDir, 'dsh'));
    const resolvedPath = resolvePnpm({ argv: [], execPath: '/nonexistent/node', env: { PATH: binDir } });
    assert.equal(resolvedPath.bundled, true);
    assert.equal(await realpath(resolvedPath.prefix[0]), await realpath(pnpmBin));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('ReleaseChecker.startUpdate handles SHA-verified success, SHA mismatch, release age, and link checkout', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ms-dsh-upd-'));
  try {
    const profileDir = join(tmp, 'profiles', 'desktop');
    const pkgDir = join(profileDir, 'node_modules', 'dsh-model-scheduler');
    await mkdir(pkgDir, { recursive: true });
    const manifestPath = join(pkgDir, 'package.json');
    await writeFile(manifestPath, JSON.stringify({ name: 'dsh-model-scheduler', version: '0.1.1' }));
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-model-scheduler': 'git+https://github.com/EncoTime/Model_Scheduler.git#abc' },
    }));

    const tarballBytes = Buffer.from('fake-tarball-content-v0.1.2');
    const goodSha = createHash('sha256').update(tarballBytes).digest('hex');
    const releasePayload = {
      tag_name: 'v0.1.2',
      html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v0.1.2',
      assets: [
        { name: 'dsh-model-scheduler-0.1.2.tgz', browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.2/dsh-model-scheduler-0.1.2.tgz' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.2/SHA256SUMS.txt' },
      ],
    };

    const makeFetch = (sha) => async (url) => {
      if (String(url).includes('api.github.com')) return new Response(JSON.stringify(releasePayload), { status: 200 });
      if (String(url).endsWith('SHA256SUMS.txt')) return new Response(`${sha}  dsh-model-scheduler-0.1.2.tgz\n`, { status: 200 });
      return new Response(tarballBytes, { status: 200 });
    };

    // 1. Happy path with SHA-256 pass and landed package.json
    const checkerOk = new ReleaseChecker({
      currentVersion: '0.1.1',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(goodSha),
      settleDelayMs: 5,
      runCommand: async ({ args, cwd }) => {
        assert.equal(cwd, profileDir);
        assert.ok(args.includes('--save-exact'));
        await writeFile(manifestPath, JSON.stringify({ name: 'dsh-model-scheduler', version: '0.1.2' }));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
    });
    checkerOk.startUpdate();
    const stOk = await checkerOk.waitForUpdateJob();
    assert.equal(stOk.job.state, 'succeeded');
    assert.equal(stOk.job.targetVersion, '0.1.2');
    assert.equal(stOk.job.restartRequired, true);

    // 2. SHA mismatch fails closed
    const checkerBadSha = new ReleaseChecker({
      currentVersion: '0.1.1',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch('0'.repeat(64)),
      runCommand: async () => { throw new Error('must not run pnpm on sha mismatch'); },
    });
    checkerBadSha.startUpdate();
    const stBadSha = await checkerBadSha.waitForUpdateJob();
    assert.equal(stBadSha.job.state, 'failed');
    assert.equal(stBadSha.job.code, 'sha_mismatch');

    // 3. minimumReleaseAge refusal reports pending
    const checkerPending = new ReleaseChecker({
      currentVersion: '0.1.1',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(goodSha),
      runCommand: async () => ({
        code: 1,
        stdout: '',
        stderr: 'ERR_PNPM_NO_MATURE_MATCHING_VERSION dsh-model-scheduler@0.1.2 was published at 2026-12-27T10:00:00.000Z, within the minimumReleaseAge cutoff (2026-12-26T10:00:00.000Z)',
      }),
    });
    checkerPending.startUpdate();
    const stPending = await checkerPending.waitForUpdateJob();
    assert.equal(stPending.job.state, 'pending');
    assert.equal(stPending.job.code, 'release_age');

    // 4. Local link: checkout is never auto-updated
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-model-scheduler': 'link:/some/local/checkout' },
    }));
    const checkerLink = new ReleaseChecker({
      currentVersion: '0.1.1',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(goodSha),
      runCommand: async () => { throw new Error('must not run pnpm on link:'); },
    });
    checkerLink.startUpdate();
    const stLink = await checkerLink.waitForUpdateJob();
    assert.equal(stLink.job.state, 'failed');
    assert.equal(stLink.job.code, 'local_checkout');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('dsh-quota parses scientific notation wallets, merges currencies, and falls back to deepseekAuth', async () => {
  assert.equal(parseDecimalWalletAmount('0E-16'), 0);
  assert.equal(parseDecimalWalletAmount('1.25e+2'), 125);
  assert.equal(parseDecimalWalletAmount('10.236'), 10.24);
  assert.equal(parseDecimalWalletAmount('bad'), null);

  const merged = mergeAccountWallets(
    [
      { currency: 'USD', balance: '0E-16' },
      { currency: 'CNY', balance: '100.00' },
    ],
    [
      { currency: 'CNY', balance: '28.50' },
      { currency: 'USD', balance: '5.5' },
    ],
  );
  assert.deepEqual(merged, [
    { currency: 'CNY', total: 128.5, toppedUp: 100, granted: 28.5 },
    { currency: 'USD', total: 5.5, toppedUp: 0, granted: 5.5 },
  ]);

  // Path A: Official deepseekAccount service
  const accRes = await fetchDshAccountQuota({
    deepseekAccount: {
      async getState() {
        return {
          status: 'credential-stored',
          links: {
            usageUrl: 'https://platform.deepseek.com/usage',
            topUpUrl: 'javascript:alert(1)',
          },
        };
      },
      async getProfile() {
        return { status: 'ready', value: { id: 'secret-id', name: 'Demo User', contact: 'user@example.com' } };
      },
      async getBalance() {
        return {
          status: 'ready',
          value: [{ currency: 'CNY', balance: '50.00' }],
          bonusWallets: [{ currency: 'CNY', balance: '12.34' }],
        };
      },
    },
  });
  assert.equal(accRes.ok, true);
  assert.equal(accRes.signedIn, true);
  assert.equal(accRes.authMode, 'account');
  assert.deepEqual(accRes.profile, { name: 'Demo User', contact: 'user@example.com' });
  assert.deepEqual(accRes.wallets, [{ currency: 'CNY', total: 62.34, toppedUp: 50, granted: 12.34 }]);
  assert.deepEqual(accRes.links, { usageUrl: 'https://platform.deepseek.com/usage' });

  // Path B: Fallback to deepseekAuth API key without leaking token
  const secretKey = 'sk-dsh-super-secret-token-value';
  const apiRes = await fetchDshAccountQuota({
    deepseekAccount: { async getState() { return { status: 'signed-out', links: {} }; } },
    deepseekAuth: {
      async authorize(req) {
        assert.deepEqual(req.accepts, ['api-key']);
        assert.equal(req.destination.path, '/user/balance');
        return {
          kind: 'api-key',
          endpoint: 'https://api.deepseek.com/user/balance',
          headers: { Authorization: `Bearer ${secretKey}` },
        };
      },
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [
            { currency: 'USD', total_balance: '10.00', topped_up_balance: '10.00', granted_balance: '0.00' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  assert.equal(apiRes.ok, true);
  assert.equal(apiRes.authMode, 'api_key');
  assert.deepEqual(apiRes.wallets, [{ currency: 'USD', total: 10, toppedUp: 10, granted: 0 }]);
  assert.equal(JSON.stringify(apiRes).includes(secretKey), false);

  // Path B error: HTTP 401 -> auth_failed
  const err401 = await fetchDshAccountQuota({
    deepseekAuth: {
      async authorize() {
        return { kind: 'api-key', endpoint: 'https://api.deepseek.com/user/balance', headers: { Authorization: `Bearer ${secretKey}` } };
      },
    },
    fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
  });
  assert.equal(err401.ok, false);
  assert.equal(err401.errorCode, 'auth_failed');

  // Path B error: HTTP 429 -> rate_limited
  const err429 = await fetchDshAccountQuota({
    deepseekAuth: {
      async authorize() {
        return { kind: 'api-key', endpoint: 'https://api.deepseek.com/user/balance', headers: { Authorization: `Bearer ${secretKey}` } };
      },
    },
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });
  assert.equal(err429.ok, false);
  assert.equal(err429.errorCode, 'rate_limited');

  // Path C: Signed out vs unavailable
  const signedOut = await fetchDshAccountQuota({
    deepseekAccount: { async getState() { return { status: 'signed-out', links: {} }; } },
  });
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.errorCode, 'not_signed_in');

  const unavailable = await fetchDshAccountQuota({});
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.errorCode, 'service_unavailable');
});

test('DshQuotaCache applies burst guard, preserves transient errors, clears on sign-out, and persists in ProviderBalanceCache', async () => {
  let callCount = 0;
  let nextResult = {
    ok: true,
    signedIn: true,
    authMode: 'account',
    profile: { name: 'Alice', contact: 'alice@example.com' },
    wallets: [{ currency: 'CNY', total: 88, toppedUp: 88, granted: 0 }],
    available: true,
    links: {},
  };
  const cacheDir = await mkdtemp(join(tmpdir(), 'ms-dsh-balcache-'));
  try {
    const cacheFilePath = join(cacheDir, 'quota-cache.json');
    const balCache = new ProviderBalanceCache({ cacheFilePath, hostSurface: 'desktop' });
    await balCache.init();

    const dshCache = new DshQuotaCache(
      async () => {
        callCount++;
        return nextResult;
      },
      { onUpdate: (snap) => balCache.setExtraQuotaSnapshot('dshQuota', snap) },
    );

    const first = await dshCache.getQuota({ forceRefresh: true });
    assert.equal(first.ok, true);
    assert.equal(callCount, 1);

    // Burst guard prevents immediate duplicate forced calls
    const second = await dshCache.getQuota({ forceRefresh: true });
    assert.equal(second.fetchedAt, first.fetchedAt);
    assert.equal(callCount, 1);

    // Transient failure preserves last-known-good snapshot
    dshCache.snapshot.fetchedAtMs = Date.now() - 60_000;
    nextResult = { ok: false, signedIn: true, authMode: 'account', errorCode: 'network_error', error: 'timeout' };
    const afterTransient = await dshCache.getQuota({ forceRefresh: true });
    assert.equal(afterTransient.ok, true);
    assert.equal(afterTransient.wallets[0].total, 88);
    assert.equal(afterTransient.lastError, 'timeout');

    // Persistent sign-out clears stale balance
    dshCache.snapshot.fetchedAtMs = Date.now() - 60_000;
    nextResult = { ok: false, signedIn: false, authMode: 'none', errorCode: 'not_signed_in', error: 'Not signed in to DeepSeek Harness account.' };
    const afterSignOut = await dshCache.getQuota({ forceRefresh: true });
    assert.equal(afterSignOut.ok, false);
    assert.equal(afterSignOut.errorCode, 'not_signed_in');
    assert.deepEqual(afterSignOut.wallets, []);

    // Persist and reload from disk
    balCache.setExtraQuotaSnapshot('dshQuota', first);
    await balCache.flush();
    const reloaded = new ProviderBalanceCache({ cacheFilePath, hostSurface: 'desktop' });
    await reloaded.init();
    assert.equal(reloaded.getExtraQuotaSnapshot('dshQuota')?.profile?.name, 'Alice');
    reloaded.clear();
    assert.equal(reloaded.getExtraQuotaSnapshot('dshQuota'), null);
    await reloaded.flush();
    assert.ok(DEFAULT_BALANCE_TTL_SEC > 0);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('ReleaseChecker hot-reloads via pluginManager (npm/tarball rollback) and hmr fallback', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ms-dsh-hotupd-'));
  try {
    const profileDir = join(tmp, 'profiles', 'desktop');
    const pkgDir = join(profileDir, 'node_modules', 'dsh-model-scheduler');
    await mkdir(pkgDir, { recursive: true });
    const manifestPath = join(pkgDir, 'package.json');
    await writeFile(manifestPath, JSON.stringify({ name: 'dsh-model-scheduler', version: '0.1.5' }));

    const tarballBytes = Buffer.from('fake-tarball-v0.1.6');
    const goodSha = createHash('sha256').update(tarballBytes).digest('hex');
    const releasePayload = {
      tag_name: 'v0.1.6',
      html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v0.1.6',
      assets: [
        { name: 'dsh-model-scheduler-0.1.6.tgz', browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.6/dsh-model-scheduler-0.1.6.tgz' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.6/SHA256SUMS.txt' },
      ],
    };
    const makeFetch = () => async (url) => {
      if (String(url).includes('api.github.com')) return new Response(JSON.stringify(releasePayload), { status: 200 });
      if (String(url).endsWith('SHA256SUMS.txt')) return new Response(`${goodSha}  dsh-model-scheduler-0.1.6.tgz\n`, { status: 200 });
      return new Response(tarballBytes, { status: 200 });
    };

    // 1. npm install -> pluginManager.updateBundle() live reload
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-model-scheduler': '0.1.5' },
    }));
    const checkerNpm = new ReleaseChecker({
      currentVersion: '0.1.5',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(),
      getPluginManager: () => ({
        updateBundle: async (name, ver) => {
          assert.equal(name, 'dsh-model-scheduler');
          assert.equal(ver, '0.1.6');
          return { from: '0.1.5', to: '0.1.6', step: 'install', result: { application: 'applied' } };
        },
      }),
    });
    checkerNpm.startUpdate();
    const stNpm = await checkerNpm.waitForUpdateJob();
    assert.equal(stNpm.job.state, 'succeeded');
    assert.equal(stNpm.job.liveReloaded, true);
    assert.equal(stNpm.job.restartRequired, false);

    // 2. tarball install -> removeBundle + installBundle live reload
    const prevSpec = 'https://github.com/EncoTime/Model_Scheduler/releases/download/v0.1.5/dsh-model-scheduler-0.1.5.tgz';
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-model-scheduler': prevSpec },
    }));
    const calls = [];
    const checkerTarOk = new ReleaseChecker({
      currentVersion: '0.1.5',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(),
      getHmr: () => ({}),
      getPluginManager: () => ({
        removeBundle: async (name) => {
          calls.push(['remove', name]);
          return { application: 'applied' };
        },
        installBundle: async (spec) => {
          calls.push(['install', spec]);
          return { application: 'applied' };
        },
      }),
    });
    checkerTarOk.startUpdate();
    const stTarOk = await checkerTarOk.waitForUpdateJob();
    assert.equal(stTarOk.job.state, 'succeeded');
    assert.equal(stTarOk.job.liveReloaded, true);
    assert.equal(stTarOk.job.restartRequired, false);
    assert.equal(calls.length, 2);

    // 3. tarball install failure -> rolls back previous spec
    const rollbackCalls = [];
    const checkerRollback = new ReleaseChecker({
      currentVersion: '0.1.5',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(),
      getHmr: () => ({}),
      getPluginManager: () => ({
        removeBundle: async () => ({ application: 'applied' }),
        installBundle: async (spec) => {
          rollbackCalls.push(spec);
          if (rollbackCalls.length === 1) return { application: 'failed', error: { diagnostic: 'boom' } };
          return { application: 'applied' };
        },
      }),
    });
    checkerRollback.startUpdate();
    const stRb = await checkerRollback.waitForUpdateJob();
    assert.equal(stRb.job.state, 'failed');
    assert.equal(rollbackCalls.length, 2);
    assert.equal(rollbackCalls[1], prevSpec);

    // 4. fallback pnpm + hmr.reconcileProfile()
    let reconciled = false;
    const checkerHmr = new ReleaseChecker({
      currentVersion: '0.1.5',
      store: { config: { updater: { repo: 'EncoTime/Model_Scheduler', channel: 'stable' } } },
      hostProfile: 'desktop',
      env: { DSH_HOME: tmp, PATH: '' },
      ownPackageJsonUrl: pathToFileURL(manifestPath),
      fetchImpl: makeFetch(),
      settleDelayMs: 5,
      runCommand: async () => {
        await writeFile(manifestPath, JSON.stringify({ name: 'dsh-model-scheduler', version: '0.1.6' }));
        return { code: 0, stdout: 'ok', stderr: '' };
      },
      getHmr: () => ({
        runExclusive: (fn) => fn(),
        reconcileProfile: async () => {
          reconciled = true;
          return { warnings: [], pending: [], restartReason: undefined };
        },
      }),
    });
    checkerHmr.startUpdate();
    const stHmr = await checkerHmr.waitForUpdateJob();
    assert.equal(reconciled, true);
    assert.equal(stHmr.job.state, 'succeeded');
    assert.equal(stHmr.job.liveReloaded, true);
    assert.equal(stHmr.job.restartRequired, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('DSH Colab Windows/Linux compatibility and clean language wording', async () => {
  const { isExecutableInPath, locateCliBinary } = await import('#core/cli-manager.mjs');
  const { COLAB_DRIVE_LOGIN_CMD } = await import('#core/colab-drive.mjs');
  const { parseColabUsageOutput } = await import('#core/colab-quota.mjs');

  assert.equal(isExecutableInPath('C:\\Users\\alice\\.local\\bin\\colab.exe', { PATH: 'C:\\Windows\\System32' }, 'win32'), false);
  assert.equal(isExecutableInPath('/home/alice/.local/bin/colab', { PATH: '/usr/bin:/home/alice/.local/bin' }, 'linux'), true);
  assert.equal(COLAB_DRIVE_LOGIN_CMD.includes('--scopes="openid,'), true);
  assert.equal(parseColabUsageOutput('', 'No recommended backend was available').errorCode, 'keyring_error');

  const tmp = await mkdtemp(join(tmpdir(), 'ms-dsh-colab-compat-'));
  try {
    const winLocalBin = join(tmp, '.local', 'bin');
    const winUvTool = join(tmp, 'AppData', 'Roaming', 'uv', 'data', 'tools', 'google-colab-cli');
    await mkdir(winLocalBin, { recursive: true });
    await mkdir(winUvTool, { recursive: true });
    await writeFile(join(winLocalBin, 'colab.exe'), 'MZstub');
    const located = locateCliBinary('colab', {
      env: { PATH: 'C:\\Windows\\System32', APPDATA: join(tmp, 'AppData', 'Roaming'), LOCALAPPDATA: join(tmp, 'AppData', 'Local') },
      home: tmp,
      platform: 'win32',
    });
    assert.ok(located);
    assert.equal(located.source, 'uv');
    assert.equal(located.inPath, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  const zhCore = JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../../packages/ui/src/locales-core/zh.json'), 'utf8'));
  const zhOverlay = JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../../adapters/dsh/src/client/locales-overlay/zh.json'), 'utf8'));
  const zh = { ...zhCore, ...zhOverlay };
  const hostHits = Object.entries(zh).filter(([, v]) => String(v).includes('宿主'));
  assert.deepEqual(hostHits, [], `DSH zh.json must not contain 宿主 wording: ${JSON.stringify(hostHits)}`);
});

test('DSH defaults to host language, falls back to English, and excludes uiLanguage from backups', async () => {
  const { createDefaultConfig, SchedulerStore } = await import('#dsh/store.mjs');
  const { getHtmlLang, pickFirstValidLocale, resolveUiLanguageFromLocale, t } = await import('#dsh/client/i18n.js');

  assert.equal(createDefaultConfig().uiLanguage, 'host');
  assert.equal(pickFirstValidLocale('', 'C', 'POSIX', 'und', 'fr-FR'), 'fr-FR');
  assert.equal(resolveUiLanguageFromLocale('fr-FR'), 'en');
  assert.equal(resolveUiLanguageFromLocale('ja_JP.UTF-8'), 'ja');
  assert.equal(resolveUiLanguageFromLocale(''), 'en');
  assert.equal(getHtmlLang('fr'), 'en');
  assert.equal(t('fr', 'langCurrentBadge'), 'Active');

  const tmp = await mkdtemp(join(tmpdir(), 'ms-dsh-lang-backup-'));
  try {
    const store = new SchedulerStore(tmp);
    await store.init();
    assert.equal(store.getConfig().uiLanguage, 'host');

    await store.updateUiLanguage('ja');
    const backup = store.exportSafeConfig('0.1.7');
    assert.equal('uiLanguage' in backup.config, false);

    // Legacy backup containing a different explicit uiLanguage must NOT overwrite local preference
    const legacyBackup = structuredClone(backup);
    legacyBackup.config.uiLanguage = 'ru';
    const imported = await store.importSafeConfig(legacyBackup, { currentPluginVersion: '0.1.7' });
    assert.equal(imported.uiLanguage, 'ja');

    // Invalid uiLanguage in a legacy backup must still be rejected
    const badBackup = structuredClone(backup);
    badBackup.config.uiLanguage = 'invalid-lang';
    await assert.rejects(() => store.importSafeConfig(badBackup, { currentPluginVersion: '0.1.7' }));

    // Legacy updater.repo pointing at retired Model_Scheduler_DSH auto-migrates to unified repo
    const legacyCfgPath = join(tmp, 'config.json');
    const diskCfg = JSON.parse(await readFile(legacyCfgPath, 'utf8'));
    diskCfg.updater = { ...(diskCfg.updater || {}), repo: 'EncoTime/Model_Scheduler_DSH', defaultRepo: 'EncoTime/Model_Scheduler_DSH' };
    await writeFile(legacyCfgPath, JSON.stringify(diskCfg, null, 2));
    const store2 = new SchedulerStore(tmp);
    await store2.init();
    assert.equal(store2.getConfig().updater.repo, 'EncoTime/Model_Scheduler');
    assert.equal(store2.getConfig().updater.defaultRepo, 'EncoTime/Model_Scheduler');

    // Importing an empty-Colab backup preserves existing local presets & Drive config
    await store2.updateColabMonitor({
      enabled: true,
      driveDirectUpload: { enabled: true, quotaProject: 'dsh-proj-123', folderId: '', folderName: 'DshOut' },
      presets: [{ id: 'dsh-keep', name: 'DSH Keep', keywords: ['use dsh keep'], accelerator: 'T4' }],
    });
    const emptyBk = store2.exportSafeConfig('3.0.0');
    emptyBk.config.colabMonitor = {
      enabled: false,
      authMode: 'oauth2',
      lowBalanceThreshold: 0,
      idleWarnMinutes: 15,
      idleAutoStopMinutes: 0,
      driveDirectUpload: { enabled: false, quotaProject: '', folderId: '', folderName: 'Model_Scheduler_Colab_Outputs' },
      presets: [],
    };
    const mergedCfg = await store2.importSafeConfig(emptyBk, { currentPluginVersion: '3.0.0' });
    assert.equal(mergedCfg.colabMonitor.presets.length, 1);
    assert.equal(mergedCfg.colabMonitor.presets[0].id, 'dsh-keep');
    assert.equal(mergedCfg.colabMonitor.driveDirectUpload.enabled, true);
    assert.equal(mergedCfg.colabMonitor.driveDirectUpload.quotaProject, 'dsh-proj-123');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('DSH i18n translates built-in DSH bind error and dist/dsh/README.md is DSH-standalone', async () => {
  const { translateServerMessage } = await import('#dsh/client/i18n.js');
  assert.equal(
    translateServerMessage('zh', 'Custom providers cannot bind the built-in dsh CLI.'),
    '自定义渠道不可绑定内置 DeepSeek Harness CLI',
  );
  assert.equal(
    translateServerMessage('en', 'Custom providers cannot bind the built-in dsh CLI.'),
    'Custom providers cannot bind the built-in DeepSeek Harness CLI',
  );
  assert.equal(
    translateServerMessage('zh', 'Custom providers cannot bind the official OpenCode subscription CLI.'),
    '自定义按量渠道不可绑定官方 OpenCode 订阅 CLI',
  );

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const pkg = JSON.parse(await readFile(join(repoRoot, 'adapters', 'dsh', 'manifest', 'package.json'), 'utf8'));
  const dshReadme = await readFile(join(repoRoot, 'dist', 'dsh', 'README.md'), 'utf8');
  assert.match(dshReadme, /Model Scheduler for DeepSeek Harness/u);
  assert.ok(dshReadme.includes(`dsh-model-scheduler-${pkg.version}.tgz`));
  assert.doesNotMatch(dshReadme, /Antigravity\s+(?:Orchestrator|Marketplace|App|IDE)/iu);

  const { verifyDshBoundary } = await import('#compliance/verify-dsh-boundary.mjs');
  const bRes = await verifyDshBoundary({ distDshDir: join(repoRoot, 'dist', 'dsh') });
  assert.equal(bRes.ok, true);
});
