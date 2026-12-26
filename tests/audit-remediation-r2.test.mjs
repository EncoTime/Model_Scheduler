import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProviderBalanceCache, queryKeyBalance } from '../src/server/balance.mjs';
import { CliManager } from '../src/server/cli-manager.mjs';
import { computeGitChangesSinceBaseline, captureGitBaseline } from '../src/server/git-handoff.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { ModelRouter } from '../src/server/router.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { checkGithubRelease } from '../src/server/updater.mjs';
import { readUiAppSource } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookScript = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

function runHook(env = {}, stdinPayload = {}) {
  const out = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify(stdinPayload),
    env: {
      ...process.env,
      MODEL_SCHEDULER_DEPTH: '0',
      MODEL_SCHEDULER_DISABLE_HOOKS: '',
      MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return JSON.parse(out.trim() || '{}');
}

function makeAbortError(signal) {
  return new Promise((_, reject) => {
    const onAbort = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

test('R2 P0-1 & P1-1: race/ensemble pass signal while draining (default & workspace CLI-first), and _runQueue waits for drain', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-r2-router-drain-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({
      name: 'FastCliA',
      baseUrl: 'https://api.openai.com/v1',
      wireApi: 'responses',
      defaultModel: 'gpt-5',
    });
    const fastId = Object.keys(store.config.providers).find((id) => id !== 'agy');
    await store.addKey(fastId, { label: 'k1', secret: 'sk-r2-fast-test-123456' });
    await store.updateRouting({
      planMode: 'race',
      planConcurrency: 2,
      plan: [
        { id: 'p1', providerId: 'agy', label: 'Agy', model: 'gemini-4-hydrogen-high', runner: 'agy', enabled: true },
        { id: 'p2', providerId: fastId, label: 'Fast', model: 'gpt-5', runner: 'codex', enabled: true },
      ],
      implementMode: 'serial',
      implement: [
        { id: 'i1', providerId: 'agy', label: 'Agy', model: 'gemini-4-hydrogen-high', runner: 'agy', enabled: true },
        { id: 'i2', providerId: fastId, label: 'Fast', model: 'gpt-5', runner: 'codex', enabled: true },
      ],
    });

    const agyQuotaCache = { getQuota: async () => ({ ok: true, authMode: 'oauth', groups: [] }) };
    const cliManager = {
      resolveExecutable: async (id) => ({ ok: true, executable: `/fake/${id}`, source: 'native' }),
      detectOne: async (id) => ({ id, installed: true, executable: `/fake/${id}` }),
    };

    const callOrder = [];
    const router = new ModelRouter({
      store,
      agyQuotaCache,
      cliManager,
      customRunners: {
        agy: async ({ stage }) => {
          callOrder.push(`agy:${stage}`);
          return { ok: true, output: `agy ${stage} ok`, usage: null, durationMs: 5 };
        },
        codex: async ({ stage }) => {
          callOrder.push(`codex:${stage}`);
          return { ok: true, output: `codex ${stage} ok`, usage: null, durationMs: 5 };
        },
      },
    });

    // Helper to simulate a saturated provider with a draining branch that finishes after 40ms
    const simulateDrain = () => {
      router.providerInFlight.set('agy', 1);
      let releaseDrain;
      const drainPromise = new Promise((r) => {
        releaseDrain = r;
      });
      router._registerDrainingBranch('agy', drainPromise);
      setTimeout(() => {
        router.providerInFlight.set('agy', 0);
        releaseDrain();
      }, 40);
    };

    // 1. Race mode without workspacePath (selectInQueueOrder branch) — previously threw ReferenceError: signal is not defined
    simulateDrain();
    const raceRes = await router.execute({ stage: 'plan', prompt: 'race no workspace', mode: 'race' });
    assert.equal(raceRes.ok, true, `race without workspace should succeed, got: ${raceRes.error}`);
    assert.equal(raceRes.mode, 'race');

    // 2. Ensemble mode WITH workspacePath (CLI-first branch) — previously skipped draining wait
    await store.updateRouting({ planMode: 'ensemble' });
    simulateDrain();
    const ensRes = await router.execute({
      stage: 'plan',
      prompt: 'ensemble with workspace',
      workspacePath: dir,
    });
    assert.equal(ensRes.ok, true, `ensemble with workspace should succeed, got: ${ensRes.error}`);
    assert.equal(ensRes.mode, 'ensemble');
    assert.equal(ensRes.candidates?.length, 2, 'ensemble should wait for draining agy and select both CLI slots');

    // 3. _runQueue serial mode waits for draining provider instead of prematurely deferring to codex
    callOrder.length = 0;
    simulateDrain();
    const serialRes = await router.execute({ stage: 'implement', prompt: 'serial drain wait', mode: 'serial' });
    assert.equal(serialRes.ok, true, `serial should succeed, got: ${serialRes.error}`);
    assert.equal(serialRes.winnerProviderId, 'agy', `expected agy to run first after drain, got: ${callOrder.join(',')}`);

    // 4. Aborting while waiting on draining provider exits cleanly with aborted status and 0 leaked slots
    const abortCtrl = new AbortController();
    router.providerInFlight.set('agy', 1);
    let releaseStuck;
    const stuckPromise = new Promise((r) => {
      releaseStuck = r;
    });
    router._registerDrainingBranch('agy', stuckPromise);
    setTimeout(() => abortCtrl.abort(), 30);
    const abortedRes = await router.execute({
      stage: 'plan',
      prompt: 'abort during drain',
      mode: 'race',
      signal: abortCtrl.signal,
    });
    releaseStuck();
    router.providerInFlight.set('agy', 0);
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.status, 'aborted');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2 P0-2 & P2: streaming redactor closes all 6 overflow leaks and preserves URL :port', () => {
  // 1. Authorization with >512 spaces before Bearer secret
  const r1 = createDeltaRedactor([]);
  const out1 = r1.write('Authorization: ' + ' '.repeat(520) + 'Bearer SuperSecretToken123456') + r1.write('REST') + r1.flush();
  assert.ok(!out1.includes('SuperSecretToken'), `leaked auth bearer secret: ${out1.slice(-80)}`);
  assert.ok(!out1.includes('REST'), `leaked auth bearer tail: ${out1.slice(-80)}`);

  // 2. Authorization with >512 spaces and split `Bea` + `rer Secret`
  const r2 = createDeltaRedactor([]);
  const out2 =
    r2.write('Authorization: ' + ' '.repeat(520) + 'Bea') +
    r2.write('rer SplitSecretToken999 next=ok') +
    r2.flush();
  assert.ok(!out2.includes('SplitSecretToken'), `leaked split bearer secret: ${out2.slice(-80)}`);
  assert.ok(out2.includes('next=ok'), `expected trailing safe text preserved: ${out2.slice(-80)}`);

  // 3. Non-env KV preserves `,safeField=true`
  const r3 = createDeltaRedactor([]);
  const out3 = r3.write('api_key: ' + ' '.repeat(520)) + r3.write('SecretToken,safeField=true') + r3.flush();
  assert.ok(!out3.includes('SecretToken'), `leaked api_key secret: ${out3.slice(-80)}`);
  assert.ok(out3.includes(',safeField=true'), `corrupted safeField after comma: ${out3.slice(-80)}`);

  // 4. Split JSON quote after >512 spaces on env KV
  const r4 = createDeltaRedactor([]);
  const out4 =
    r4.write('OPENAI_API_KEY=' + ' '.repeat(520)) +
    r4.write('\\') +
    r4.write('"SuperSecretEnv" done') +
    r4.flush();
  assert.ok(!out4.includes('SuperSecretEnv'), `leaked split JSON env secret: ${out4.slice(-80)}`);
  assert.ok(out4.includes('done'), `expected trailing text preserved: ${out4.slice(-80)}`);

  // 5. >1024 spaces after Bearer prefix
  const r5 = createDeltaRedactor([]);
  const out5 = r5.write('Bearer ' + ' '.repeat(1100)) + r5.write('DeepSpaceSecret777 ok') + r5.flush();
  assert.ok(!out5.includes('DeepSpaceSecret777'), `leaked >1024 space bearer secret: ${out5.slice(-80)}`);
  assert.ok(out5.includes('ok'), `expected trailing safe text preserved: ${out5.slice(-80)}`);

  // 6. URL with >512-char username before :pass@host
  const r6 = createDeltaRedactor([]);
  const out6 = r6.write('https://' + 'u'.repeat(520)) + r6.write(':SuperSecretPass@example.com/path') + r6.flush();
  assert.ok(!out6.includes('SuperSecretPass'), `leaked URL password after long username: ${out6.slice(-80)}`);
  assert.ok(out6.includes('@example.com/path'), `expected URL host/path preserved: ${out6.slice(-80)}`);

  // 7. Short secret prefix (<8 chars) right at >512 overflow boundary
  const r7 = createDeltaRedactor([]);
  const out7 = r7.write('Bearer ' + ' '.repeat(510) + 'LEAKED7') + r7.write('REST ok') + r7.flush();
  assert.ok(!out7.includes('LEAKED7'), `leaked short prefix before chunk boundary: ${out7.slice(-80)}`);
  assert.ok(!out7.includes('REST'), `leaked short prefix tail: ${out7.slice(-80)}`);
  assert.ok(out7.includes('ok'), `expected trailing text preserved: ${out7.slice(-80)}`);

  // 8. P2: >512-char hostname with :port (no @) must NOT be falsely redacted
  const r8 = createDeltaRedactor([]);
  const out8 = r8.write('https://' + 'a'.repeat(520) + ':8080') + r8.write('/api/v1') + r8.flush();
  assert.ok(out8.includes(':8080/api/v1'), `expected :8080/api/v1 preserved, got: ${out8.slice(-40)}`);
  assert.ok(!out8.includes('[redacted]'), `unexpected redaction of URL port: ${out8.slice(-40)}`);
});

test('R2 P0-3: ProviderBalanceCache.refreshProvidersBatch never deadlocks on duplicate or AB-BA batches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r2-balance-batch-'));
  try {
    const cache = new ProviderBalanceCache(dir);
    await cache.init();
    const mkItem = (id, host) => ({
      provider: { id, name: id, templateId: 'custom', kind: 'payg', cli: 'auto' },
      baseUrl: `https://${host}/v1`,
      keyEntries: [{ id: `k-${id}`, label: 'k', enabled: true, secret: `sk-r2-${id}-123456` }],
      balanceAuth: null,
    });
    const fetchImpl = async (url) => {
      await new Promise((r) => setTimeout(r, 15));
      if (String(url).includes('/subscription')) {
        return new Response(JSON.stringify({ hard_limit_usd: 100 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ total_usage: 2000 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const a = mkItem('provA', 'relay-a.example.test');
    const b = mkItem('provB', 'relay-b.example.test');

    // Duplicate provider in same batch (forceRefresh: true & false)
    const dupRes = await Promise.race([
      cache.refreshProvidersBatch([a, a], { forceRefresh: true, fetchImpl, batchDelayMs: 0 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('self-deadlock on [A, A]')), 2000)),
    ]);
    assert.equal(dupRes.results.length, 2);
    assert.equal(dupRes.results[0].ok, true);
    assert.equal(dupRes.results[1].ok, true);

    // Concurrent AB-BA batches
    const [rAB, rBA] = await Promise.race([
      Promise.all([
        cache.refreshProvidersBatch([a, b], { forceRefresh: false, ttlSec: 0, fetchImpl, batchDelayMs: 0 }),
        cache.refreshProvidersBatch([b, a], { forceRefresh: false, ttlSec: 0, fetchImpl, batchDelayMs: 0 }),
      ]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('AB-BA deadlock')), 2000)),
    ]);
    assert.equal(rAB.results.length, 2);
    assert.equal(rBA.results.length, 2);
    assert.equal(cache.inFlight.size, 0, 'inFlight must be empty after concurrent batches settle');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2 P1-2: git-handoff filters brace renames cleanly and omits unfiltered summary count', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ms-r2-git-handoff-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    await mkdir(join(repo, 'src', 'sub'), { recursive: true });
    await writeFile(join(repo, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(repo, 'src', 'sub', 'b.js'), 'export const b = 1;\n', 'utf8');
    await writeFile(join(repo, 'pre.js'), 'export const pre = 1;\n', 'utf8');
    git('add', '.');
    git('commit', '-m', 'init');

    // Pre-existing dirty file + newly modified file in real git repo
    await writeFile(join(repo, 'pre.js'), 'export const pre = 2;\n', 'utf8');
    const baseline = await captureGitBaseline(repo);
    await writeFile(join(repo, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
    const changes = await computeGitChangesSinceBaseline(repo, baseline);
    assert.ok(changes.newlyChangedFiles.includes('src/a.js'));
    assert.ok(!changes.diffStat.includes('pre.js'), 'pre-existing file line must be filtered out');
    assert.ok(!/\bfiles?\s+changed\b/u.test(changes.diffStat), 'unfiltered summary line must be omitted when lines were dropped');
    assert.ok(changes.diffStat.includes('src/a.js'), 'newly modified file stat line must be kept');

    // Verify exact brace-rename normalization (`{src => }/a.js` & `src/{sub => }/b.js`) in filter logic
    const ghSrc = await readFile(join(rootDir, 'src', 'server', 'git-handoff.mjs'), 'utf8');
    const filterMatch = ghSrc.match(/if \(rawDiffStat && !truncated\) \{[\s\S]*?\n  \}/);
    assert.ok(filterMatch, 'expected diffStat filter block in git-handoff.mjs');
    const runFilter = new Function(
      'rawDiffStat',
      'truncated',
      'newlyChangedSet',
      `let filteredDiffStat = rawDiffStat; ${filterMatch[0]}; return filteredDiffStat;`,
    );
    const filtered = runFilter(
      ' {src => }/a.js | 1 +\n src/{sub => }/b.js | 1 +\n pre.js | 1 +\n 3 files changed, 3 insertions(+)',
      false,
      new Set(['a.js', 'src/b.js']),
    );
    assert.ok(filtered.includes('{src => }/a.js'));
    assert.ok(filtered.includes('src/{sub => }/b.js'));
    assert.ok(!filtered.includes('pre.js'));
    assert.ok(!/\bfiles?\s+changed\b/u.test(filtered));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('R2 P1-3 & P2: store rejects duplicate opencode with templateId:"" and normalizes updater.repo URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r2-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const exported = structuredClone(store.exportSafeConfig());
    exported.config.providers.oc_one = {
      id: 'oc_one',
      name: 'OpenCodeOne',
      templateId: 'opencode',
      kind: 'subscription',
      cli: 'opencode',
      enabled: true,
      baseUrl: 'https://opencode.ai/zen/v1',
      wireApi: 'chat',
      defaultModel: 'kimi-k2.5',
    };
    exported.config.providers.opencode = {
      id: 'opencode',
      name: 'OpenCodeTwo',
      templateId: '',
      kind: 'subscription',
      cli: 'opencode',
      enabled: true,
      baseUrl: 'https://opencode.ai/zen/v1',
      wireApi: 'chat',
      defaultModel: 'kimi-k2.5',
    };
    await assert.rejects(() => store.importSafeConfig(exported));

    const valid = structuredClone(store.exportSafeConfig());
    valid.config.updater = {
      repo: 'https://github.com/ExampleOwner/ExampleRepo.git',
      channel: 'stable',
    };
    await store.importSafeConfig(valid);
    assert.equal(store.config.updater.repo, 'ExampleOwner/ExampleRepo');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2 P1-4: index.mjs caps formatCompletedRunResponse cleanly at 512 KiB without splitting surrogates', async () => {
  const indexSrc = await readFile(join(rootDir, 'src', 'server', 'index.mjs'), 'utf8');
  assert.ok(indexSrc.includes('MAX_MCP_RESULT_BYTES = 512 * 1024'));
  assert.ok(indexSrc.includes('sliceUtf8Safe'));
  assert.ok(indexSrc.includes('outputTruncated: true'));
  // Extract and run the exact helper in isolation
  const match = indexSrc.match(/const MAX_MCP_RESULT_BYTES[\s\S]*?function formatCappedOutput[\s\S]*?\n  \}/);
  assert.ok(match, 'expected formatCappedOutput helper in index.mjs');
  const factory = new Function(`${match[0]}; return { MAX_MCP_RESULT_BYTES, formatCappedOutput };`);
  const { MAX_MCP_RESULT_BYTES, formatCappedOutput } = factory();
  const hugeEmojiBody = '🚀'.repeat(200_000); // 800 KB UTF-8, 2-unit UTF-16 surrogates
  const out = formatCappedOutput('[Stage 2 Succeeded]\n\n', hugeEmojiBody, { ok: true });
  assert.ok(Buffer.byteLength(out.text, 'utf8') <= MAX_MCP_RESULT_BYTES);
  assert.equal(out.meta.outputTruncated, true);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(out.text), false);
});

test('R2 P1-5: PreToolUse hasUserOptOut ignores engineering/debug/refactor prompts while honoring real opt-outs', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-r2-optout-'));
  const workspaceDir = join(work, 'workspace');
  const configDir = join(work, 'plugin-data');
  const transcriptPath = join(work, 'transcript.jsonl');
  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'config.json'), JSON.stringify({ triggerMode: 'global' }), 'utf8');
    await writeFile(transcriptPath, '', 'utf8');

    const invoke = (lastUserInput) =>
      runHook(
        { MODEL_SCHEDULER_DATA_DIR: configDir },
        {
          hookEventName: 'PreToolUse',
          cwd: workspaceDir,
          workspacePaths: [workspaceDir],
          transcriptPath,
          lastUserInput,
          toolCall: { name: 'edit_file', args: { Path: join(workspaceDir, 'src', 'app.mjs') } },
        },
      );

    // Must NOT opt out (must stay denied in global mode)
    const engineeringPrompts = [
      'fix the bug where users cannot disable Model Scheduler',
      'When users disable Model Scheduler, the UI crashes',
      'refactor without Model Scheduler support',
      '修复不使用 Model Scheduler 时的判断逻辑',
      '修复跳过 Model Scheduler 时的 bug',
    ];
    for (const p of engineeringPrompts) {
      const res = invoke(p);
      assert.equal(res.decision, 'deny', `engineering prompt falsely opted out: "${p}"`);
    }

    // MUST opt out (allow direct edit)
    const optOutPrompts = [
      "don't use Model Scheduler for this edit",
      'skip Model Scheduler and patch directly',
      '不使用 Model Scheduler，直接改',
      '不用三模型，直接修复',
    ];
    for (const p of optOutPrompts) {
      const res = invoke(p);
      assert.notEqual(res.decision, 'deny', `real opt-out prompt should be allowed: "${p}"`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('R2 P1-6: updater fetchSafeGithubBody maps hop deadline abort to localized timeout error', async () => {
  const res = await checkGithubRelease({
    repo: 'EncoTime/Model_Scheduler',
    currentVersion: '1.3.14',
    timeoutMs: 1000,
    fetchImpl: (_url, init) => makeAbortError(init?.signal),
  });
  assert.equal(res.status, 'error');
  assert.ok(res.message.includes('超时'), `expected localized timeout message, got: ${res.message}`);
});

test('R2 P1-7: Kimi Coding usage fails closed on empty usage and returns 0% when limit <= 0', async () => {
  const emptyRes = await queryKeyBalance({
    baseUrl: 'https://api.kimi.com/coding/v1',
    apiKey: 'sk-kimi-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ usage: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.errorCode, 'query_failed');

  const zeroLimitRes = await queryKeyBalance({
    baseUrl: 'https://api.kimi.com/coding/v1',
    apiKey: 'sk-kimi-test-123456',
    fetchImpl: async () =>
      new Response(JSON.stringify({ usage: { limit: 0, remaining: 50 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(zeroLimitRes.ok, true);
  assert.equal(zeroLimitRes.remainingPercent, 0);
  assert.equal(zeroLimitRes.remaining, 0);
});

test('R2 P1-8: CliManager preserves latestFailedAtMs when local-only detect merges concurrent cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r2-climgr-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const mgr = new CliManager(store);
    const failedAt = Date.now() - 1000;
    mgr.lastCustomPaths.set('codex', '');
    mgr.cache.set('codex', {
      state: { id: 'codex', installed: false, latestVersion: null },
      detectedAtMs: Date.now() - 999_999,
      latestCheckedAtMs: 0,
      latestFailedAtMs: failedAt,
    });
    const prevRun = mgr.detectOne('codex', { forceRefresh: false, checkLatest: false });
    await prevRun;
    const after = mgr.cache.get('codex');
    assert.equal(after.latestFailedAtMs, failedAt, 'local-only detect must preserve latestFailedAtMs backoff');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2 P2: http-runner strips thinking params on "not a valid thinking/reasoning" 400 error', async () => {
  const seenBodies = [];
  const res = await runHttpTask({
    prompt: 'hello',
    model: 'gpt-5',
    baseUrl: 'https://api.openai.com/v1',
    wireApi: 'chat',
    apiKey: 'sk-r2-http-test-123456',
    effort: 'high',
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init.body || '{}'));
      seenBodies.push(parsed);
      if (seenBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Value is not a valid thinking level' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'retried ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  assert.equal(res.ok, true);
  assert.equal(seenBodies.length, 2, 'should retry once after stripping thinking params');
  assert.equal('reasoning_effort' in seenBodies[1], false);
});

test('R2 P1-9..P1-13 & P2: UI CSS and render/state guards are wired cleanly', async () => {
  const css = await readFile(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const appJs = await readUiAppSource();

  // P1-12: #model-catalog-body vertical flex gap
  assert.match(css, /#model-catalog-body\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*gap:\s*12px/su);
  // P1-9: live DOM lookup for #btn-load-packy-groups
  assert.ok(appJs.includes("const liveBtn = document.getElementById('btn-load-packy-groups');"));
  // P1-10: loadRecentLogs guards entry render
  assert.match(appJs, /const loadRecentLogs = async[\s\S]{0,400}uiState\.inFlightMutations === 0/su);
  // P1-11: pendingToolResult gated on inFlightMutations === 0
  assert.ok(appJs.includes('if (uiState.pendingToolResult && !uiState.dragging && uiState.inFlightMutations === 0)'));
  assert.ok(appJs.includes('if (uiState.pendingToolResult && uiState.inFlightMutations === 0)'));
  // P2: data-default-open & aria-activedescendant cleanup
  assert.ok(appJs.includes('data-default-open='));
  assert.ok(appJs.includes("inp.removeAttribute?.('aria-activedescendant');"));
});
