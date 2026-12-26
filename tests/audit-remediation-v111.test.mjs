import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { parseAgyUsageJson } from '../src/server/agy-quota.mjs';
import { fetchHttpModels } from '../src/server/catalog.mjs';
import { locateCliBinary, planCliUninstall } from '../src/server/cli-manager.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { FAILURE_KINDS, classifyFailure } from '../src/server/failures.mjs';
import { captureGitBaseline, computeGitChangesSinceBaseline } from '../src/server/git-handoff.mjs';
import { PluginLogger } from '../src/server/logger.mjs';
import { fetchWithRetry } from '../src/server/net-retry.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { ModelRouter } from '../src/server/router.mjs';
import { quoteCmdArg } from '../src/server/runners/base.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { extractOpencodeOutput } from '../src/server/runners/opencode-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { PluginUpdater, parseAgyPluginListJson } from '../src/server/updater.mjs';
import { createZipBuffer, extractZipBuffer } from '../src/server/zip-util.mjs';
import { MESSAGES, t, translateServerMessage } from '../src/ui/i18n.js';

const execFileAsync = promisify(execFile);

test('createDeltaRedactor holds back and redacts generic secrets split across arbitrary chunk boundaries', () => {
  const samples = [
    'Authorization: Bearer my-super-secret-bearer-token-999888777 done',
    'Found key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 here',
    'Token ghp_abcdefghijklmnopqrstuvwxyz1234567890 in log',
    'export OPENAI_API_KEY=sk-live-secret-value-123456789012345\nnext',
  ];

  for (const sample of samples) {
    for (const chunkSize of [1, 2, 3, 5, 7, 13]) {
      const redactor = createDeltaRedactor([]);
      let out = '';
      for (let i = 0; i < sample.length; i += chunkSize) {
        out += redactor.write(sample.slice(i, i + chunkSize));
      }
      out += redactor.flush();
      assert.ok(!out.includes('my-super-secret-bearer-token-999888777'), `Bearer leaked (chunk=${chunkSize}): ${out}`);
      assert.ok(!out.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'), `sk- leaked (chunk=${chunkSize}): ${out}`);
      assert.ok(!out.includes('ghp_abcdefghijklmnopqrstuvwxyz1234567890'), `ghp_ leaked (chunk=${chunkSize}): ${out}`);
      assert.ok(!out.includes('sk-live-secret-value-123456789012345'), `env secret leaked (chunk=${chunkSize}): ${out}`);
    }
  }
});

test('PluginLogger redacts secrets in metadata BEFORE truncating to 3997 chars and bumps statsVersion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-log-redact-'));
  try {
    const logger = new PluginLogger({ defaultDir: dir, maxFileBytes: 1024 * 1024 });
    const v0 = logger.getStatsVersion();
    const hugeSecret = 'sk-' + 'A'.repeat(24) + 'SECRET_TAIL_9999999999';
    const padding = 'x'.repeat(3969) + ' ';
    logger.info('plugin', 'test.redact', 'checking truncation redaction', {
      payload: padding + hugeSecret,
    });
    await logger.flush();
    assert.ok(logger.getStatsVersion() > v0);

    const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
    assert.ok(files.length > 0, 'expected jsonl log file');
    const raw = await readFile(join(dir, files[0]), 'utf8');
    assert.ok(!raw.includes('SECRET_TAIL_9999999999'), 'secret tail must not survive truncation');
    assert.ok(!raw.includes('sk-AAAA'), 'secret prefix must be redacted before truncation');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('classifyFailure prioritizes Anthropic 400 billing exhaustion and narrows does-not-exist to model errors', () => {
  const billing400 = classifyFailure({
    httpStatus: 400,
    stderr: '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
  });
  assert.equal(billing400.kind, FAILURE_KINDS.QUOTA_EXHAUSTED);

  const genericFileMissing = classifyFailure({
    exitCode: 1,
    stderr: 'Error: ENOENT: file does not exist at /tmp/foo.txt',
  });
  assert.notEqual(genericFileMissing.kind, FAILURE_KINDS.CLIENT_ERROR);

  const modelMissing = classifyFailure({
    exitCode: 1,
    stderr: 'The model `gpt-nonexistent-99` does not exist or you do not have access to it.',
  });
  assert.equal(modelMissing.kind, FAILURE_KINDS.CLIENT_ERROR);
});

test('ModelRouter: keyless CLI AUTH_INVALID gets finite cooldown, catches unexpected runner throw, matches display name, clears completedRuns', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-v111-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const packy = await store.addProvider({
      name: 'PackyCode Relay',
      baseUrl: 'https://cf.api.fan',
      wireApi: 'responses',
      defaultModel: 'gpt-test',
    });
    await store.updateProvider('agy', { enabled: true });
    await store.updateProvider(packy.id, {
      defaultModel: 'gpt-test',
      selectedModels: ['gpt-test'],
      fetchedModels: ['gpt-test'],
    });
    await store.updateRouting({
      plan: [
        { id: 's1', providerId: 'agy', model: 'gemini-3-pro', label: 'AGY', enabled: true, quotaGroup: 'Gemini' },
        { id: 's2', providerId: packy.id, model: 'gpt-test', label: 'Packy', enabled: true, quotaGroup: '' },
      ],
    });
    await store.addKey(packy.id, { label: 'k1', secret: 'sk-packy-valid-1234567890123456' });

    let callCount = 0;
    const router = new ModelRouter({
      store,
      cliManager: {
        resolveExecutable: async () => ({ executable: '/usr/bin/fake' }),
        getAllStatus: () => ({
          agy: { installed: true, executable: '/usr/bin/fake' },
          codex: { installed: true, executable: '/usr/bin/fake' },
        }),
      },
      agyQuotaCache: {
        getQuota: async () => ({ ok: true, groups: [{ group: 'Gemini', minRemainingPercent: 90, windows: [] }] }),
      },
      customRunners: {
        agy: async () => {
          callCount++;
          return {
            ok: false,
            exitCode: 1,
            status: 401,
            stderr: '401 Unauthorized: please login',
            stdout: '',
            output: '',
          };
        },
        codex: async () => {
          callCount++;
          if (callCount === 2) {
            throw new Error('unexpected internal runner crash');
          }
          return { ok: true, output: 'SUCCESS_PLAN', stdout: 'SUCCESS_PLAN', stderr: '' };
        },
        http: async () => ({ ok: true, output: 'HTTP_FALLBACK', stdout: 'HTTP_FALLBACK', stderr: '' }),
      },
    });

    // Run 1: agy gets 401 -> finite cooldown (not permanent null); codex throws -> caught cleanly
    const res1 = await router.execute({ stage: 'plan', prompt: 'design something', workspacePath: dir });
    assert.equal(res1.ok, false);
    const agyCd = store.getProviderCooldown('agy:Gemini');
    assert.ok(agyCd, 'agy should be placed in cooldown');
    assert.ok(agyCd.until && Date.parse(agyCd.until) > Date.now(), 'keyless CLI AUTH_INVALID must use finite cooldown, not permanent null');
    assert.ok(res1.attempts.some((a) => String(a.error || '').includes('unexpected internal runner crash')));

    // Run 2: preferredProvider matches case-insensitive display name "packycode relay" via startRun/waitForRun
    const started = router.startRun({
      stage: 'plan',
      prompt: 'design with preferred display name',
      workspacePath: dir,
      preferredProvider: 'packycode relay',
    });
    assert.equal(started.ok, true);
    const waited = await router.waitForRun(started.runId, { waitMs: 5000 });
    assert.equal(waited.done, true);
    assert.equal(waited.result.ok, true);
    assert.equal(waited.result.winnerProviderId, packy.id);
    assert.ok(router.completedRuns.has(started.runId));

    router.clearCompletedRuns();
    assert.equal(router.completedRuns.size, 0);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('SchedulerStore: SSRF metadata blocking (Alibaba & IPv4-mapped IPv6), prototype pollution guard, expired key recovery, clearProviderCooldown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-v111-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();

    // SSRF rejected in addProvider & setBalanceCredentials
    await assert.rejects(
      () => store.addProvider({ name: 'BadSSRF1', baseUrl: 'http://169.254.169.254/latest' }),
    );
    await assert.rejects(
      () => store.addProvider({ name: 'BadSSRF2', baseUrl: 'http://100.100.100.200/latest/meta-data/' }),
    );
    await assert.rejects(
      () => store.addProvider({ name: 'BadSSRF3', baseUrl: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }),
    );
    await assert.rejects(
      () => store.addProvider({ name: 'BadSSRF4', baseUrl: 'http://[::ffff:100.100.100.200]/latest/meta-data/' }),
    );

    const added = await store.addProvider({ name: 'SafeProv', baseUrl: 'https://api.example.com/v1' });
    await assert.rejects(
      () => store.updateProvider(added.id, { baseUrl: 'http://100.100.100.200/v1' }),
    );
    await assert.rejects(
      () => store.setBalanceCredentials(added.id, { consoleUrl: 'http://169.254.169.254', userId: '1', systemAccessToken: 'tok' }),
    );

    // Prototype keys rejected
    await assert.rejects(() => store.updateProvider('__proto__', { enabled: false }));
    await assert.rejects(() => store.updateProvider('constructor', { enabled: false }));
    await assert.rejects(() => store.deleteProvider('prototype'));

    // Expired exhausted key recovers in getPublicKeys()
    const { added: keyMeta } = await store.addKey(added.id, { label: 'k1', secret: 'sk-test-recover-1234567890' });
    await store.updateKeyMeta(added.id, keyMeta.id, {
      status: 'exhausted',
      cooldownUntil: new Date(Date.now() - 5000).toISOString(),
    });
    const pubKeys = store.getPublicKeys(added.id);
    assert.equal(pubKeys[0].status, 'unknown');
    assert.equal(pubKeys[0].cooldownUntil, null);

    // clearProviderCooldown(providerId) clears all composite keys for that exact providerId
    store.setProviderCooldown('agy:Gemini', { cooldownMs: 120_000, status: 'rate_limited' });
    store.setProviderCooldown('agy:Claude', { cooldownMs: 120_000, status: 'exhausted' });
    store.setProviderCooldown('agy-other:Gemini', { cooldownMs: 120_000, status: 'rate_limited' });
    store.clearProviderCooldown('agy');
    assert.equal(store.getProviderCooldown('agy:Gemini'), null);
    assert.equal(store.getProviderCooldown('agy:Claude'), null);
    assert.ok(store.getProviderCooldown('agy-other:Gemini'), 'must not clear other provider sharing prefix');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('StateStore: unreadable secrets.json throws FS error instead of silently wiping stored secrets', async (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('POSIX non-root chmod test only');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-eacces-'));
  try {
    const store1 = new SchedulerStore(dir);
    await store1.init();
    const prov = await store1.addProvider({ name: 'OpenAI Test', baseUrl: 'https://api.openai.com/v1' });
    await store1.addKey(prov.id, { label: 'keepme', secret: 'sk-do-not-wipe-123456789012' });
    await store1.flushWrites();

    const secPath = join(dir, 'secrets.json');
    await chmod(secPath, 0o000);
    try {
      const store2 = new SchedulerStore(dir);
      await assert.rejects(() => store2.init(), (err) => err && (err.code === 'EACCES' || err.code === 'EPERM'));
    } finally {
      await chmod(secPath, 0o600);
    }

    // Verify secrets.json was NOT overwritten or wiped
    const raw = await readFile(secPath, 'utf8');
    assert.ok(raw.includes('sk-do-not-wipe-123456789012'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('updater: parseAgyPluginListJson tolerates [INFO] prefix and PluginUpdater retries channel detection after transient failure', async () => {
  const parsed = parseAgyPluginListJson(
    '[INFO] Loading installed plugins...\n[{"name":"model-scheduler","source":"antigravity-plugins-official","path":"/tmp/ms"}]\n[INFO] Done',
  );
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed[0].name, 'model-scheduler');

  let calls = 0;
  const updater = new PluginUpdater({
    store: { getConfig: () => ({ updater: {} }) },
    pluginRoot: '/tmp/nonexistent-plugin-root',
    currentVersion: '1.1.1',
    listPluginsImpl: async () => {
      calls++;
      if (calls === 1) return null; // simulate transient agy CLI failure -> default fallback
      return [{ name: 'model-scheduler', source: 'antigravity-plugins-official', path: '/tmp/nonexistent-plugin-root' }];
    },
  });
  const ch1 = await updater.resolveInstallChannel();
  assert.equal(ch1.managed, false);
  const ch2 = await updater.resolveInstallChannel();
  assert.equal(ch2.managed, true);
  assert.equal(calls, 2, 'must retry channel detection when prior attempt fell back to default');
});

test('catalog, agy-quota, and net-retry edge cases', async () => {
  // catalog HTTP 200 { success: false }
  const catRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-12345',
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, message: 'invalid api key' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(catRes.ok, false);
  assert.match(String(catRes.error || ''), /invalid api key/u);

  // agy-quota: integer 1 must stay 1% (not 100%) and extreme timestamps must not crash
  const parsed = parseAgyUsageJson(
    JSON.stringify({
      groups: [
        {
          name: 'Gemini',
          remainingPercent: 1,
          resetAt: 99999999999999999,
        },
      ],
    }),
  );
  assert.ok(Array.isArray(parsed) && parsed.length === 1);
  assert.equal(parsed[0].minRemainingPercent, 1);

  // net-retry: totalBudgetMs caps retries on HTTP 503
  let attempts = 0;
  const { response: res } = await fetchWithRetry('https://api.example.com/health', {
    fetchImpl: async () => {
      attempts++;
      return new Response('unavailable', {
        status: 503,
        headers: { 'retry-after': '60' },
      });
    },
    timeoutMs: 100,
    maxRetries: 5,
    baseDelayMs: 3000,
    maxDelayMs: 5000,
    shouldRetryResponse: (r) => r.status === 503,
  });
  assert.equal(res.status, 503);
  assert.equal(attempts, 1, 'must stop retrying when remaining totalBudgetMs is insufficient');
});

test('runners: quoteCmdArg quotes `=`, http-runner redacts output secrets, opencode-runner filters reasoning/tool & detects JSON errors', async () => {
  assert.equal(quoteCmdArg('--model=gpt-6.3'), '"--model=gpt-6.3"');

  const secret = 'sk-http-output-leak-1234567890abcdef';
  const httpRes = await runHttpTask({
    baseUrl: 'https://api.example.com/v1',
    wireApi: 'chat',
    model: 'm1',
    apiKey: secret,
    prompt: 'hi',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: `Echoed key ${secret} ok` } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  assert.equal(httpRes.ok, true);
  assert.ok(!httpRes.output.includes(secret), 'http-runner must redact secrets from output');
  assert.ok(!httpRes.stdout.includes(secret), 'http-runner must redact secrets from stdout');

  // opencode-runner: filter reasoning/tool events and surface structured error event
  const clean = extractOpencodeOutput(
    [
      JSON.stringify({ type: 'reasoning', part: { text: 'internal chain of thought' } }),
      JSON.stringify({ type: 'tool_use', part: { text: 'ls -la' } }),
      JSON.stringify({ type: 'text', part: { text: 'Final visible answer.' } }),
    ].join('\n'),
  );
  assert.equal(clean.text, 'Final visible answer.');
  assert.equal(clean.error, '');

  const errored = extractOpencodeOutput(
    JSON.stringify({ type: 'error', error: { message: 'model quota exceeded' } }),
  );
  assert.ok(errored.error && errored.error.includes('model quota exceeded'));
});

test('cli-manager: POSIX X_OK skips non-executable decoy and planCliUninstall protects native installs', async () => {
  if (process.platform !== 'win32') {
    const dir = await mkdtemp(join(tmpdir(), 'ms-cli-xok-'));
    try {
      const decoy = join(dir, 'codex');
      await writeFile(decoy, '#!/bin/sh\necho hi\n', { mode: 0o644 });
      const resNonExec = locateCliBinary('codex', {
        env: { PATH: dir },
        home: dir,
        platform: process.platform,
        execPath: join(dir, 'node'),
      });
      assert.notEqual(
        resNonExec?.displayPath,
        decoy,
        'non-executable 0o644 decoy must not be matched as binary on POSIX',
      );

      // Once chmod +x (0o755), locateCliBinary must match the decoy cleanly.
      await chmod(decoy, 0o755);
      const resExec = locateCliBinary('codex', {
        env: { PATH: dir },
        home: dir,
        platform: process.platform,
        execPath: join(dir, 'node'),
      });
      assert.equal(resExec?.displayPath, decoy);
      assert.equal(resExec?.executable, decoy);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // planCliUninstall must refuse npm uninstall for native/custom source
  const nativePlan = planCliUninstall(
    'claude',
    {
      executable: '/Users/example/.local/bin/claude',
      displayPath: '/Users/example/.local/bin/claude',
      source: 'native',
    },
    {
      platform: 'darwin',
      env: { PATH: '' },
      brewExecutable: '',
    },
  );
  assert.equal(nativePlan.mode, 'manual');
  assert.match(String(nativePlan.reason || ''), /refusing to run npm uninstall/iu);
});

test('git-handoff: monorepo subdir, nested untracked dir (-uall), and deleted files; diagnostics includes triggers.mode and opencodeQuota', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-git-mono-'));
  try {
    await execFileAsync('git', ['init'], { cwd: work });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: work });
    const sub = join(work, 'packages', 'app');
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, 'keep.txt'), 'v1\n', 'utf8');
    await writeFile(join(sub, 'todelete.txt'), 'bye\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: work });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: work });

    const baseline = await captureGitBaseline(sub);
    assert.equal(baseline.isGitRepo, true);

    await mkdir(join(sub, 'newdir', 'nested'), { recursive: true });
    await writeFile(join(sub, 'newdir', 'nested', 'a.js'), 'export const a = 1;\n', 'utf8');
    await unlink(join(sub, 'todelete.txt'));

    const diff = await computeGitChangesSinceBaseline(sub, baseline);
    assert.ok(diff.newlyChangedFiles.some((f) => f.endsWith('newdir/nested/a.js')));
    assert.ok(diff.newlyChangedFiles.some((f) => f.endsWith('todelete.txt')));
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  const report = buildDiagnosticsReport({
    config: {
      triggerMode: 'global',
      triggers: [{ id: 't1', phrase: '用调度器', enabled: true }],
      providers: {},
      routing: { plan: [], implement: [] },
      failover: {},
    },
    opencodeQuota: { ok: true, windows: [{ id: 'rolling', remainingPercent: 80 }], fetchedAt: Date.now() },
  });
  assert.equal(report.triggers.mode, 'global');
  assert.equal(report.opencodeQuota.ok, true);
});

test('zip-util: preserves +x on POSIX, rejects macOS symlink (hostOs=19), allows ..env', async () => {
  const dst = await mkdtemp(join(tmpdir(), 'ms-zip-dst-'));
  try {
    const zipBuf = createZipBuffer([
      { name: 'run.sh', data: Buffer.from('#!/bin/sh\necho ok\n', 'utf8'), mode: 0o755 },
      { name: '..env', data: Buffer.from('KEY=1\n', 'utf8'), mode: 0o644 },
    ]);
    await extractZipBuffer(zipBuf, dst);

    const envContent = await readFile(join(dst, '..env'), 'utf8');
    assert.equal(envContent, 'KEY=1\n');
    if (process.platform !== 'win32') {
      const st = await stat(join(dst, 'run.sh'));
      assert.ok((st.mode & 0o111) !== 0, 'executable bit must be preserved on POSIX');
    }

    // Craft a synthetic zip buffer with hostOs=19 (macOS) symlink mode 0o120777 in central directory
    const symZip = Buffer.from(zipBuf);
    const cdOffset = symZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdOffset >= 0);
    // Byte offset 5 in CD header is versionMadeBy high byte (hostOS = 19 macOS)
    symZip[cdOffset + 5] = 19;
    // Byte offset 38..41 in CD header is externalFileAttributes (Unix mode in upper 16 bits)
    symZip.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
    const symDst = await mkdtemp(join(tmpdir(), 'ms-zip-sym-'));
    try {
      await assert.rejects(() => extractZipBuffer(symZip, symDst), /symlink/iu);
    } finally {
      await rm(symDst, { recursive: true, force: true });
    }
  } finally {
    await rm(dst, { recursive: true, force: true });
  }
});

test('i18n: SHA-256 failure maps to dedicated key (not errParamInvalid) and all 6 locales stay 100% key-aligned', () => {
  const msgEn = translateServerMessage('en', 'SHA-256 校验未通过，已中止更新以保护本机安全');
  assert.equal(msgEn, t('en', 'errSha256VerificationFailed'));
  assert.notEqual(msgEn, t('en', 'errParamInvalid'));

  const baseKeys = Object.keys(MESSAGES.zh).sort();
  for (const [lang, dict] of Object.entries(MESSAGES)) {
    assert.deepEqual(Object.keys(dict).sort(), baseKeys, `Locale ${lang} key mismatch`);
  }
});

test('slot.effort: agy strips effort cleanly, external providers persist & forward effort, http-runner maps wireApis', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-effort-v111-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const packy = await store.addProvider({
      name: 'PackyCode Effort',
      baseUrl: 'https://cf.api.fan',
      wireApi: 'responses',
      defaultModel: 'gpt-6.3-astra',
    });
    await store.addKey(packy.id, { label: 'k1', secret: 'sk-effort-test-1234567890' });

    await store.updateRouting({
      plan: [
        { id: 's-agy', providerId: 'agy', model: 'gemini-4-neon-high', label: 'AGY', enabled: true, quotaGroup: 'Gemini', effort: 'xhigh' },
        { id: 's-packy', providerId: packy.id, model: 'gpt-6.3-astra', label: 'Packy', enabled: true, quotaGroup: '', effort: 'xhigh' },
      ],
    });
    // Antigravity models carry official effort suffixes; store must normalize agy slot.effort to ''
    assert.equal(store.getConfig().routing.plan[0].effort, '');
    assert.equal(store.getConfig().routing.plan[1].effort, 'xhigh');

    // Backup export/import validates effort enum
    const backup = store.exportSafeConfig('1.1.1');
    assert.equal(backup.config.routing.plan[0].effort, '');
    assert.equal(backup.config.routing.plan[1].effort, 'xhigh');
    await store.importSafeConfig(backup, { currentPluginVersion: '1.1.1' });
    assert.equal(store.getConfig().routing.plan[1].effort, 'xhigh');

    const badBackup = structuredClone(backup);
    badBackup.config.routing.plan[1].effort = 'ultra-invalid';
    await assert.rejects(() => store.importSafeConfig(badBackup, { currentPluginVersion: '1.1.1' }), /配置参数错误/u);

    // Router forwards external slot.effort to runner
    let seenEffort = null;
    const router = new ModelRouter({
      store,
      cliManager: { resolveExecutable: async () => ({ executable: '/usr/bin/fake' }) },
      agyQuotaCache: { getQuota: async () => ({ ok: true, groups: [{ group: 'Gemini', minRemainingPercent: 95, windows: [] }] }) },
      customRunners: {
        codex: async (opts) => {
          seenEffort = opts.effort;
          return { ok: true, output: 'PLAN_OK', stdout: 'PLAN_OK', stderr: '' };
        },
      },
    });
    const res = await router.execute({
      stage: 'plan',
      prompt: 'plan',
      workspacePath: dir,
      preferredProvider: packy.id,
    });
    assert.equal(res.ok, true);
    assert.equal(seenEffort, 'xhigh');

    // http-runner maps effort across responses / chat / anthropic and omits when empty
    const capturedBodies = [];
    const mockFetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }], output_text: 'ok', content: [{ type: 'text', text: 'ok' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    await runHttpTask({ baseUrl: 'https://api.example.com/v1', wireApi: 'responses', model: 'gpt-6.3-astra', apiKey: 'sk-test-12345678', prompt: 'hi', effort: 'max', fetchImpl: mockFetch });
    await runHttpTask({ baseUrl: 'https://api.example.com/v1', wireApi: 'chat', model: 'deepseek-flash', apiKey: 'sk-test-12345678', prompt: 'hi', effort: 'high', fetchImpl: mockFetch });
    await runHttpTask({ baseUrl: 'https://api.example.com', wireApi: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-test-12345678', prompt: 'hi', effort: 'max', fetchImpl: mockFetch });
    await runHttpTask({ baseUrl: 'https://api.example.com/v1', wireApi: 'responses', model: 'gpt-6.3-astra', apiKey: 'sk-test-12345678', prompt: 'hi', effort: '', fetchImpl: mockFetch });

    assert.deepEqual(capturedBodies[0].reasoning, { effort: 'max' });
    assert.equal(capturedBodies[1].reasoning_effort, 'high');
    assert.deepEqual(capturedBodies[2].thinking, { type: 'adaptive' });
    assert.deepEqual(capturedBodies[2].output_config, { effort: 'max' });
    assert.ok(capturedBodies[2].max_tokens >= 32768);
    assert.equal(capturedBodies[3].reasoning, undefined);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});
