import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  fetchHttpModels,
  normalizeBaseUrl,
  parseAgyModelsOutput,
  parseOpencodeModelsOutput,
} from '../src/server/catalog.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import {
  buildHandoffPromptSection,
  captureGitBaseline,
  computeGitChangesSinceBaseline,
  parsePorcelainZ,
} from '../src/server/git-handoff.mjs';

const execFileAsync = promisify(execFile);

test('git-handoff tracks new files, CJK paths (core.quotepath=false), and re-modified pre-existing dirty files', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-git-handoff-'));
  try {
    await execFileAsync('git', ['init'], { cwd: work });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: work });

    await writeFile(join(work, 'existing.txt'), 'v1\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: work });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: work });

    // Pre-existing dirty modification before Stage 3 starts
    await writeFile(join(work, 'existing.txt'), 'v2-pre-existing\n', 'utf8');
    const baseline = await captureGitBaseline(work);
    assert.equal(baseline.isGitRepo, true);
    assert.deepEqual(baseline.preExistingFiles, ['existing.txt']);

    // Stage 3 modifies the already-dirty file AND creates a new CJK file
    await writeFile(join(work, 'existing.txt'), 'v3-stage3-edited\n', 'utf8');
    await writeFile(join(work, '中文文件.txt'), 'hello\n', 'utf8');

    const diff = await computeGitChangesSinceBaseline(work, baseline);
    assert.equal(diff.isGitRepo, true);
    assert.ok(diff.newlyChangedFiles.includes('中文文件.txt'));
    assert.ok(diff.newlyChangedFiles.includes('existing.txt'));

    const section = buildHandoffPromptSection(
      [{ providerId: 'openai', model: 'gpt-6.3-astra', failureKind: 'rate_limited', outcome: 'failed' }],
      diff,
    );
    assert.ok(section.includes('中文文件.txt'));
    assert.ok(section.includes('existing.txt'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('diagnostics report never leaks secrets, key labels, prompts, or workspace paths', () => {
  const secret = 'sk-super-secret-value-99887766';
  const report = buildDiagnosticsReport({
    pluginVersion: '1.0.0',
    config: {
      uiLanguage: 'zh',
      providers: {
        openai: {
          kind: 'payg',
          cli: 'auto',
          enabled: true,
          wireApi: 'chat',
          defaultModel: 'gpt-5',
          baseUrl: 'https://relay.example.com/v1',
          fetchedModels: ['gpt-5'],
          selectedModels: ['gpt-5'],
        },
      },
      routing: { plan: [{ providerId: 'openai', runner: 'auto' }], implement: [] },
      failover: { agyReservePercent: 5 },
      logging: { enabled: true, level: 'info', retentionHours: 72, dir: '/custom/secret/path' },
      triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
    },
    publicKeys: {
      openai: [{ id: 'k1', label: 'MyPrivateKeyLabel', masked: 'sk-***7766', enabled: true, status: 'healthy' }],
    },
    cliStates: { codex: { installed: true, version: '0.180.0', source: 'npm' } },
    agyQuota: null,
    providerQuotas: {},
    runs: [
      {
        id: 'r1',
        stage: 'plan',
        status: 'failed',
        startedAt: '2026-12-18T00:00:00.000Z',
        durationMs: 120,
        changedFiles: ['secret-workspace/file.ts'],
        attempts: [
          {
            providerId: 'openai',
            model: 'gpt-5',
            outcome: 'failed',
            failureKind: 'auth_invalid',
            error: `401 rejected key ${secret}`,
          },
        ],
      },
    ],
    secrets: [secret],
  });

  const text = JSON.stringify(report);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes('MyPrivateKeyLabel'));
  assert.ok(!text.includes('/custom/secret/path'));
  assert.ok(!text.includes('secret-workspace/file.ts'));
  assert.equal(report.logging.customDirConfigured, true);
  assert.equal(report.recentRuns[0].changedFileCount, 1);
});

test('catalog normalizeBaseUrl, fetchHttpModels, and CLI output parsers handle edge cases', async () => {
  assert.equal(normalizeBaseUrl('api.openai.com', 'chat'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('https://api.anthropic.com/', 'anthropic'), 'https://api.anthropic.com');
  assert.equal(
    normalizeBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'chat'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  );

  const secret = 'sk-catalog-secret-123456';
  const okRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com',
    apiKey: secret,
    wireApi: 'chat',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }] }),
    }),
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.models, ['m-a', 'm-b']);

  const errRes = await fetchHttpModels({
    baseUrl: 'https://api.example.com',
    apiKey: secret,
    wireApi: 'chat',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => `invalid key ${secret}`,
    }),
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.error.includes(secret));

  assert.deepEqual(parseAgyModelsOutput('Available Models:\n- Gemini Pro  fast\n- Claude Opus  smart'), [
    'Gemini Pro',
    'Claude Opus',
  ]);
  assert.deepEqual(parseOpencodeModelsOutput('opencode-go/deepseek-v4.1-flash\nopencode-go/glm-5'), [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/glm-5',
  ]);
});

test('buildDiagnosticsReport tolerates null/primitive runs and non-array attempts', () => {
  const report = buildDiagnosticsReport({
    pluginVersion: '1.0.0',
    config: {
      providers: {},
      routing: { plan: [], implement: [] },
    },
    publicKeys: {},
    cliStates: {},
    agyQuota: null,
    providerQuotas: {},
    runs: [
      null,
      'not-a-run',
      42,
      {
        id: 'r-primitive-attempts',
        stage: 'plan',
        status: 'failed',
        startedAt: '2026-12-18T00:00:00.000Z',
        durationMs: 10,
        attempts: 'not-an-array',
      },
      {
        id: 'r-mixed-attempts',
        stage: 'implement',
        status: 'succeeded',
        startedAt: '2026-12-18T00:01:00.000Z',
        durationMs: 20,
        attempts: [
          null,
          'bad-attempt',
          {
            providerId: 'openai',
            model: 'gpt-5',
            outcome: 'succeeded',
            durationMs: 5,
          },
        ],
      },
    ],
  });

  assert.equal(report.recentRuns.length, 2);
  assert.equal(report.recentRuns[0].id, 'r-primitive-attempts');
  assert.deepEqual(report.recentRuns[0].attempts, []);
  assert.equal(report.recentRuns[1].id, 'r-mixed-attempts');
  assert.equal(report.recentRuns[1].attempts.length, 1);
  assert.equal(report.recentRuns[1].attempts[0].providerId, 'openai');
  assert.equal(report.recentRuns[1].attempts[0].outcome, 'succeeded');

  const invalidRuns = buildDiagnosticsReport({
    pluginVersion: '1.0.0',
    config: { providers: {}, routing: { plan: [], implement: [] } },
    publicKeys: {},
    cliStates: {},
    agyQuota: null,
    providerQuotas: {},
    runs: 'not-an-array',
  });
  assert.deepEqual(invalidRuns.recentRuns, []);
});

test('Batch 2 git-handoff & catalog: parsePorcelainZ discards incomplete trailing records on truncation, catalog preserves query params and follows bounded pagination', async () => {
  // 1. Truncated -z output discards incomplete trailing record and incomplete rename pair
  const truncatedNormal = parsePorcelainZ(' M a.txt\0?? partial_name', { truncated: true });
  assert.deepEqual([...truncatedNormal.keys()], ['a.txt']);

  const truncatedRename = parsePorcelainZ(' M a.txt\0R  new.txt\0', { truncated: true });
  assert.deepEqual([...truncatedRename.keys()], ['a.txt']);

  const completeRename = parsePorcelainZ('R  new.txt\0old.txt\0 M b.txt\0', { truncated: false });
  assert.deepEqual([...completeRename.keys()], ['new.txt', 'b.txt']);

  // 2. fetchHttpModels preserves existing query params and paginates with deduplication & repeated-cursor guard
  const seenUrls = [];
  const res = await fetchHttpModels({
    baseUrl: 'https://relay.example.com/v1?tenant=acme',
    apiKey: 'sk-cat-page-123',
    wireApi: 'chat',
    fetchImpl: async (url) => {
      seenUrls.push(url);
      const u = new URL(url);
      if (!u.searchParams.has('after_id')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }], has_more: true, last_id: 'cursor-1' }),
          { status: 200 },
        );
      }
      if (u.searchParams.get('after_id') === 'cursor-1') {
        return new Response(
          JSON.stringify({ data: [{ id: 'm2' }, { id: 'm3' }], has_more: true, last_id: 'cursor-1' }),
          { status: 200 },
        );
      }
      throw new Error('should stop on repeated cursor');
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.models, ['m1', 'm2', 'm3']);
  assert.equal(seenUrls.length, 2);
  assert.equal(new URL(seenUrls[0]).searchParams.get('tenant'), 'acme');
  assert.equal(new URL(seenUrls[1]).searchParams.get('tenant'), 'acme');
  assert.equal(new URL(seenUrls[1]).searchParams.get('after_id'), 'cursor-1');

  // 3. Gemini pagination via nextPageToken capped at 10 pages
  let gemCalls = 0;
  const gemRes = await fetchHttpModels({
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'gem-key',
    wireApi: 'gemini',
    fetchImpl: async () => {
      gemCalls++;
      return new Response(
        JSON.stringify({
          models: [{ name: `models/gemini-${gemCalls}`, supportedGenerationMethods: ['generateContent'] }],
          nextPageToken: `tok-${gemCalls}`,
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(gemRes.ok, true);
  assert.equal(gemCalls, 10, 'pagination must stop at 10 pages');
  assert.equal(gemRes.models.length, 10);
});

test('fetchHttpModels preserves page 0 on page 1 network error and honors has_more:false with after_id', async () => {
  let netCalls = 0;
  const partialRes = await fetchHttpModels({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      netCalls++;
      if (netCalls === 1) {
        return new Response(
          JSON.stringify({ data: [{ id: 'm1' }], has_more: true, last_id: 'm1' }),
          { status: 200 },
        );
      }
      throw new Error('socket hang up');
    },
  });
  assert.equal(partialRes.ok, true);
  assert.deepEqual(partialRes.models, ['m1']);

  let stopCalls = 0;
  const stopRes = await fetchHttpModels({
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'sk-test',
    fetchImpl: async () => {
      stopCalls++;
      return new Response(
        JSON.stringify({ data: [{ id: 'm-only' }], has_more: false, after_id: 'cursor-ignored' }),
        { status: 200 },
      );
    },
  });
  assert.equal(stopRes.ok, true);
  assert.equal(stopCalls, 1);
  assert.deepEqual(stopRes.models, ['m-only']);
});

test('buildDiagnosticsReport excludes cooldown/malformed cooldownUntil keys and includes routingModes & run metadata', () => {
  const report = buildDiagnosticsReport({
    pluginVersion: '1.3.0',
    config: {
      uiLanguage: 'en',
      routing: {
        plan: [{ providerId: 'p1', runner: 'auto' }],
        implement: [],
        planMode: 'parallel',
        implementMode: 'serial',
        planConcurrency: 3,
        implementConcurrency: 2,
        maxParallel: 3,
      },
      providers: {
        p1: { id: 'p1', name: 'P1', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'chat', defaultModel: 'm' },
      },
    },
    publicKeys: {
      p1: [
        { enabled: true, status: 'healthy', cooldownUntil: null },
        { enabled: true, status: 'cooldown', cooldownUntil: null },
        { enabled: true, status: 'healthy', cooldownUntil: 'invalid-ts' },
      ],
    },
    runs: [
      { id: 'r1', stage: 'plan', mode: 'parallel', pluginVersion: '1.3.0', status: 'succeeded', attempts: [] },
    ],
  });
  assert.equal(report.providers.p1.healthyKeyCount, 1);
  assert.equal(report.routingModes.planMode, 'parallel');
  assert.equal(report.routingModes.planConcurrency, 3);
  assert.equal(report.recentRuns[0].mode, 'parallel');
  assert.equal(report.recentRuns[0].pluginVersion, '1.3.0');
});

test('buildDiagnosticsReport redacts Windows forward-slash and UNC paths while preserving HTTPS URLs', () => {
  const report = buildDiagnosticsReport({
    pluginVersion: '1.3.13',
    config: {
      uiLanguage: 'en',
      routing: { plan: [], implement: [] },
      providers: {},
    },
    publicKeys: {},
    runs: [
      {
        id: 'r1',
        stage: 'plan',
        status: 'failed',
        pluginVersion: '1.3.13',
        attempts: [
          {
            providerId: 'p1',
            model: 'm1',
            outcome: 'failed',
            error: 'Fail C:/Users/alice/repo calling https://api.example.com/v1',
          },
          {
            providerId: 'p2',
            model: 'm2',
            outcome: 'failed',
            error: 'Fail \\\\server\\share\\file calling https://api.example.com/v1',
          },
        ],
      },
    ],
  });
  const e1 = report.recentRuns[0].attempts[0].error;
  const e2 = report.recentRuns[0].attempts[1].error;
  assert.ok(!e1.includes('C:/Users/alice'), `forward-slash Windows path must be redacted: ${e1}`);
  assert.ok(e1.includes('<local-path>'), `expected <local-path> placeholder: ${e1}`);
  assert.ok(e1.includes('https://api.example.com/v1'), `HTTPS URL must remain intact: ${e1}`);
  assert.ok(!e2.includes('\\\\server\\share'), `UNC path must be redacted: ${e2}`);
  assert.ok(e2.includes('<local-path>'), `expected <local-path> placeholder: ${e2}`);
  assert.ok(e2.includes('https://api.example.com/v1'), `HTTPS URL must remain intact: ${e2}`);
});

test('Round 3 diagnostics fixes: space/tilde/file:// paths, URL userinfo, null/NaN guards, and expired numeric cooldown', () => {
  assert.doesNotThrow(() => buildDiagnosticsReport());
  const report = buildDiagnosticsReport({
    pluginVersion: '1.3.13',
    config: { providers: { p1: { enabled: true, kind: 'payg' } }, routing: {} },
    publicKeys: {
      p1: [
        null,
        { id: 'k1', enabled: true, status: 'cooldown', cooldownUntil: new Date(Date.now() - 60_000).toISOString() },
        { id: 'k2', enabled: true, status: 'cooldown', cooldownUntil: Date.now() - 60_000 },
        { id: 'k3', enabled: true, status: 'exhausted', cooldownUntil: Date.now() + 60_000 },
      ],
    },
    opencodeQuota: { ok: true, minRemainingPercent: Number.NaN, windows: [{ id: '5h', remainingPercent: 37 }] },
    secrets: 'invalid-non-array',
    runs: [
      {
        id: 'r-r3',
        stage: 'plan',
        status: 'failed',
        attempts: [
          { providerId: 'p1', model: 'm1', outcome: 'failed', error: 'ENOENT /Users/John Doe/My Repo/secret.js' },
          { providerId: 'p1', model: 'm1', outcome: 'failed', error: 'file://localhost/Users/alice/app/file.mjs' },
          { providerId: 'p1', model: 'm1', outcome: 'failed', error: 'Read ~/private/key.txt failed' },
          { providerId: 'p1', model: 'm1', outcome: 'failed', error: 'Fetch https://u:pw123456@proxy.internal/v1' },
        ],
      },
    ],
  });
  assert.equal(report.providers.p1.healthyKeyCount, 2);
  assert.equal(report.opencodeQuota.minRemainingPercent, 37);
  const errs = report.recentRuns[0].attempts.map((a) => a.error);
  assert.ok(!errs[0].includes('John Doe') && !errs[0].includes('secret.js'), errs[0]);
  assert.ok(!errs[1].includes('alice'), errs[1]);
  assert.ok(!errs[2].includes('private/key.txt'), errs[2]);
  assert.ok(!errs[3].includes('pw123456'), errs[3]);
});

test('captureGitBaseline uses null-prototype objects for preExistingHashes and preExistingMap', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-git-nullproto-'));
  try {
    await execFileAsync('git', ['init'], { cwd: work });
    await writeFile(join(work, 'a.txt'), 'hello', 'utf8');
    const baseline = await captureGitBaseline(work);
    assert.equal(baseline.isGitRepo, true);
    assert.equal(Object.getPrototypeOf(baseline.preExistingHashes), null);
    assert.equal(Object.getPrototypeOf(baseline.preExistingMap), null);
    assert.equal(baseline.preExistingHashes.toString, undefined);
    assert.equal(baseline.preExistingMap.constructor, undefined);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Round 4 git-handoff fixes: sk-* paths not redacted, rename sources tracked, and handoff list capped', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-git-r4-'));
  const skRepo = join(work, 'sk-frontend');
  try {
    await (await import('node:fs/promises')).mkdir(join(skRepo, 'src'), { recursive: true });
    await execFileAsync('git', ['init'], { cwd: skRepo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: skRepo });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: skRepo });
    const srcDir = join(skRepo, 'src');
    await writeFile(join(srcDir, 'sk-navigation.ts'), 'export const a = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: skRepo });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: skRepo });
    await writeFile(join(srcDir, 'sk-navigation.ts'), 'export const a = 2;\n', 'utf8');

    const baseline = await captureGitBaseline(skRepo);
    assert.ok(!baseline.repoRoot.includes('[redacted]'), baseline.repoRoot);
    assert.ok(baseline.preExistingFiles.includes('src/sk-navigation.ts'), JSON.stringify(baseline.preExistingFiles));

    const pDefault = parsePorcelainZ('R  allowed.mjs\0out_of_scope.mjs\0');
    assert.equal(pDefault.has('out_of_scope.mjs'), false);
    const pWithSources = parsePorcelainZ('R  allowed.mjs\0out_of_scope.mjs\0', { includeRenameSources: true });
    assert.equal(pWithSources.get('out_of_scope.mjs'), 'RD');

    const manyFiles = Array.from({ length: 500 }, (_, i) => `src/generated/file_${i}_very_long_name.mjs`);
    const handoff = buildHandoffPromptSection(
      [{ providerId: 'p1', model: 'm1', failureKind: 'rate_limited' }],
      { isGitRepo: true, newlyChangedFiles: manyFiles, diffStat: '' },
    );
    assert.ok(handoff.length < 5000, `handoff should be capped, got ${handoff.length}`);
    assert.match(handoff, /\(\+\d+ more\)/u);

    const zeroEditHandoff = buildHandoffPromptSection(
      [{ providerId: 'p1', model: 'm1', failureKind: 'rate_limited' }],
      { isGitRepo: true, newlyChangedFiles: [], diffStat: '' },
    );
    assert.match(zeroEditHandoff, /before modifying workspace files/u);
    assert.equal(zeroEditHandoff.includes('Check existing edits'), false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
