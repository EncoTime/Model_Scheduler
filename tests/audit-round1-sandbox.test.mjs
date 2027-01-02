import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProviderBalanceCache } from '#core/balance.mjs';
import { classifyColabCreateFailure } from '#core/colab-ops.mjs';
import { clearAdcFallbackProjectCache, AdcDriveStatusCache } from '#core/colab-drive.mjs';
import { formatCompletedRunResult } from '#core/host-service.mjs';
import {
  clearPackyConsoleTokensCache,
  fetchPackyConsoleTokens,
  getPackyGroupCompliance,
} from '#core/packycode.mjs';
import { buildStage3ImplementPrompt } from '#core/stage-prompts.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { buildSessionHookContext as buildCodexHookContext } from '#codex/triggers.mjs';
import { buildSkillDescription as buildOpencodeSkillDesc, buildWorkflowSkillContent as buildOpencodeSkill } from '#opencode/triggers.mjs';
import { createOpencodeTools } from '#opencode/host/tools.mjs';
import { commitOrphanBranch } from '../scripts/export-dist-branches.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function startTempServer(handler) {
  const server = http.createServer(handler);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => server.close(res)),
  };
}

test('R1 P0-2: getPackyGroupCompliance skips HTTP probe when inferredGroup is empty', () => {
  const res = getPackyGroupCompliance({
    id: 'packycode',
    name: 'PackyCode',
    baseUrl: 'https://cf.api.fan/v1',
    tokenGroup: '',
  });
  assert.equal(res.skipHttpProbe, true);
});

test('R1 P0-1: ProviderBalanceCache.refreshProvider skips HTTP probe for unified PackyCode with inferred empty group', async () => {
  let hits = 0;
  const srv = await startTempServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total_available: 100 }));
  });
  try {
    const cache = new ProviderBalanceCache();
    const provider = {
      id: 'packycode-uni',
      templateId: 'packycode',
      name: 'PackyCode',
      kind: 'packycode',
      baseUrl: `${srv.url}/v1`,
      wireApi: 'openai',
      tokenGroup: '',
      unifiedGroups: true,
      enabled: true,
    };
    const rec = await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries: [{ id: 'k1', secret: 'sk-test-packy-000000000000001', tokenGroup: '', groupSource: 'inferred' }],
      forceRefresh: true,
      ttlSec: 60,
    });
    assert.equal(hits, 0, 'must not fire HTTP probe for inferred empty PackyCode group');
    assert.ok(rec);
  } finally {
    await srv.close();
  }
});

test('R1 P1-1: ProviderBalanceCache honors Retry-After: 120 beyond default 60s at +70s', async () => {
  let hits = 0;
  const srv = await startTempServer((req, res) => {
    hits += 1;
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });
  try {
    const cache = new ProviderBalanceCache();
    const provider = {
      id: 'custom-429',
      name: 'Custom 429',
      kind: 'custom',
      templateId: 'newapi',
      baseUrl: `${srv.url}/v1`,
      wireApi: 'openai',
      enabled: true,
    };
    const keyEntries = [{ id: 'k1', secret: 'sk-429-test-00000000000000001' }];
    const baseNow = Date.now();
    await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries,
      forceRefresh: true,
      ttlSec: 60,
      now: baseNow,
    });
    assert.equal(hits, 1);
    await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries,
      ttlSec: 60,
      now: baseNow + 70_000,
    });
    assert.equal(hits, 1, 'Retry-After: 120 must still suppress refresh at +70s');
    await cache.refreshProvider({
      provider,
      baseUrl: provider.baseUrl,
      keyEntries,
      ttlSec: 60,
      now: baseNow + 125_000,
    });
    assert.equal(hits, 2, 'Should allow refresh once Retry-After: 120 expires');
  } finally {
    await srv.close();
  }
});

test('R1 P1-2: fetchPackyConsoleTokens handles 1-indexed pagination and returns all 150 unique tokens', async () => {
  clearPackyConsoleTokensCache();
  const seenPages = [];
  const srv = await startTempServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = Number(u.searchParams.get('p') || '0');
    seenPages.push(p);
    const items = [];
    const start = p <= 1 ? 0 : 100;
    const count = p <= 1 ? 100 : 50;
    for (let i = 0; i < count; i++) {
      const id = start + i + 1;
      items.push({
        id,
        name: `tok-${id}`,
        key: `sk-tok-${String(id).padStart(4, '0')}xxxx${String(id).padStart(4, '0')}`,
        group: id % 2 === 0 ? 'claude' : 'codex',
        status: 1,
      });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        data: {
          page: p <= 1 ? 1 : 2,
          page_size: 100,
          total: 150,
          items,
        },
      }),
    );
  });
  try {
    const out = await fetchPackyConsoleTokens({
      consoleUrl: srv.url,
      systemAccessToken: 'sys-tok-test',
      userId: '42',
      forceRefresh: true,
    });
    assert.equal(out.ok, true);
    assert.equal(out.tokens.length, 150);
    assert.deepEqual(seenPages, [0, 2]);
  } finally {
    await srv.close();
  }
});

test('R1 P1-5: classifyColabCreateFailure does not treat 403 entitlement/capacity errors as hard_stop', () => {
  const c1 = classifyColabCreateFailure({
    stderr: 'Error 403 Forbidden: no quota or entitlement for this accelerator',
  });
  assert.notEqual(c1, 'hard_stop');
  assert.equal(c1, 'entitlement_refused');

  const c2 = classifyColabCreateFailure({
    errorCode: 'auth_failed',
    stderr: 'HTTP 401 Unauthenticated: Token has been expired or revoked',
  });
  assert.equal(c2, 'hard_stop');
});

test('R1 P1-9: AdcDriveStatusCache.clear invokes fallback project cache clear cleanly', async () => {
  clearAdcFallbackProjectCache();
  let calls = 0;
  const cache = new AdcDriveStatusCache(async () => {
    calls += 1;
    return { ok: true, email: 'u@example.com', quotaProject: '', expiresInSec: 60 };
  });
  await cache.getStatus({ now: 1000 });
  cache.clear();
  await cache.getStatus({ now: 1001 });
  assert.equal(calls, 2);
});

test('R1 P0-11 & P1-8: SchedulerStore parses fenced JSON presets and preserves concurrent secrets on importSafeConfig', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r1-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const fenced = [
      'Here is your config:',
      '```json',
      JSON.stringify({
        format: 'model-scheduler-colab-presets-v1',
        presets: [
          {
            id: 'r1-demo',
            name: 'R1 Demo',
            keywords: ['run r1 demo'],
            accelerator: 'L4',
            highMem: false,
            autoFallback: false,
            lifecycle: 'persistent',
            outputMode: 'keep_remote',
          },
        ],
      }),
      '```',
    ].join('\n');
    const imp = await store.importColabPresets(fenced, { mode: 'merge' });
    assert.equal(imp.addedCount, 1);
    assert.equal(store.config.colabMonitor.presets.some((p) => p.id === 'r1-demo'), true);

    const added = await store.addProvider({
      templateId: 'deepseek',
      name: 'DeepSeek R1 Test',
      baseUrl: 'https://api.deepseek.com/v1',
      wireApi: 'chat',
    });
    const pid = added.id;
    await store.addKey(pid, { label: 'k1', secret: 'sk-concurrent-secret-1234567890' });
    const backup = store.exportSafeConfig('3.0.2');
    const imported = await store.importSafeConfig(backup, { currentPluginVersion: '3.0.2' });
    assert.ok(imported);
    assert.equal(store.selectCandidateKeys(pid, Date.now(), { advanceCursor: false }).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R1 Prompt P1-2: buildStage3ImplementPrompt places Allowed Target Files above custom/task/spec', () => {
  const prompt = buildStage3ImplementPrompt({
    task: 'Edit a.js',
    spec: 'Change fn()',
    customPrompt: 'Check edge cases',
    targetFiles: ['src/a.js', 'src/b.js'],
    nonce: 'deadbeef',
  });
  const rulesIdx = prompt.indexOf('Rules:');
  const boundaryIdx = prompt.indexOf('## Allowed Target Files (Stage 3 parallel boundary)');
  const customIdx = prompt.indexOf('## User Additional Requirements');
  const goalIdx = prompt.indexOf('## Goal');
  const specIdx = prompt.indexOf('## Specification');
  assert.ok(rulesIdx >= 0);
  // Shared Stage 3 custom prompt precedes per-shard Allowed Target Files so parallel shards share KV prefix cache.
  assert.ok(customIdx > rulesIdx);
  assert.ok(boundaryIdx > customIdx);
  assert.ok(goalIdx > boundaryIdx);
  assert.ok(specIdx > goalIdx);
});

test('R1 P0-4: formatCompletedRunResult preserves header, error, Trace, and outOfScopeChangedFiles on partial stdout', () => {
  const res = formatCompletedRunResult(
    {
      ok: false,
      stage: 'implement',
      runId: 'run-r1',
      status: 'failed',
      providerName: 'Mock',
      model: 'm1',
      error: 'boom error',
      output: 'partial stdout output',
      attempts: [{ providerId: 'mock', model: 'm1', runnerId: 'http', failureKind: 'error' }],
      outOfScopeChangedFiles: ['unrelated/x.js', 'unrelated/y.js'],
    },
    { includeHeader: true },
  );
  assert.match(res.text, /boom error/u);
  assert.match(res.text, /Trace:/u);
  assert.match(res.text, /unrelated\/x\.js/u);
  assert.deepEqual(res.meta.outOfScopeChangedFiles, ['unrelated/x.js', 'unrelated/y.js']);
});

test('R1 Codex hook & OpenCode skill precision checks', () => {
  const hugePrompt = '要求'.repeat(700);
  const presets = Array.from({ length: 10 }, (_, i) => ({
    id: `p-${i}`,
    name: `Preset ${i}`,
    enabled: true,
    keywords: [`run preset ${i}`, `start p${i}`],
    accelerator: 'A100',
    autoFallback: true,
    fallbackChain: [{ accelerator: 'L4', highMem: false }],
    taskPrompt: 'T'.repeat(200),
  }));
  const ctx = buildCodexHookContext(
    {
      triggerMode: 'global',
      triggers: [],
      routing: { stagePrompts: { overall: { enabled: true, text: hugePrompt } } },
      colabMonitor: { enabled: true, presets, driveDirectUpload: { enabled: true } },
    },
    { createRuntimeScript: '/x/create.mjs', driveUploadScript: '/x/upload.mjs' },
  );
  assert.ok(ctx.length <= 2850, `expected <= 2850 chars, got ${ctx.length}`);
  assert.match(ctx, /Never bypass Stage 2\/3/u);
  assert.match(ctx, /<\/stage1_req_[a-f0-9]+>/u);
  assert.match(ctx, /<\/colab_presets_[a-f0-9]+>/u);

  const ocDesc = buildOpencodeSkillDesc([], 'global');
  assert.match(ocDesc, /model_scheduler_run_detail_plan/u);
  assert.doesNotMatch(ocDesc, /\bartifacts\b/iu);
  const ocSkill = buildOpencodeSkill({ triggerMode: 'global', triggers: [] });
  assert.match(ocSkill, /model_scheduler_run_detail_plan/u);
  assert.match(ocSkill, /model_scheduler_poll_scheduler_run/u);

  const ocTools = createOpencodeTools({
    getRoutingSummary: async () => ({ text: 'ok' }),
    runStageTool: async () => ({ text: 'ok' }),
    pollSchedulerRun: async () => ({ text: 'ok' }),
  });
  const planTool = ocTools.find((t) => t.name === 'run_detail_plan');
  const implTool = ocTools.find((t) => t.name === 'run_code_implement');
  assert.ok(planTool.input.properties.sessionTitle);
  assert.ok(implTool.input.properties.sessionTitle);
});

test('R1 Batch 4: commitOrphanBranch commits all files even with global core.excludesFile ignoring *.js', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-r1-export-'));
  try {
    const stageDir = join(root, 'stage');
    const targetRepo = join(root, 'repo');
    const excludes = join(root, 'global-ignore');
    await mkdir(stageDir, { recursive: true });
    await mkdir(targetRepo, { recursive: true });
    await writeFile(excludes, '*.js\n', 'utf8');
    await writeFile(join(stageDir, 'package.json'), '{"name":"demo","version":"3.0.2"}\n', 'utf8');
    await writeFile(join(stageDir, 'index.js'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['init'], { cwd: targetRepo, stdio: 'ignore' });
    const origGlobal = process.env.GIT_CONFIG_GLOBAL;
    const cfgFile = join(root, 'gitconfig');
    await writeFile(cfgFile, `[core]\n\texcludesFile = ${excludes}\n`, 'utf8');
    process.env.GIT_CONFIG_GLOBAL = cfgFile;
    try {
      commitOrphanBranch('dist/test-r1', stageDir, '3.0.2', {
        push: false,
        expectedFileCount: 2,
        targetRepoDir: targetRepo,
      });
    } finally {
      if (origGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = origGlobal;
    }
    const files = execFileSync('git', ['ls-tree', '-r', '--name-only', 'refs/heads/dist/test-r1'], {
      cwd: targetRepo,
      encoding: 'utf8',
    })
      .split(/\r?\n/u)
      .filter(Boolean)
      .sort();
    assert.deepEqual(files, ['index.js', 'package.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('R1 Batch 4: install.sh normalizes bare version, rejects missing arg, and aborts on .marketplace-managed', async () => {
  const installer = join(repoRoot, 'scripts', 'install.sh');
  const dry = execFileSync('bash', [installer, '--platform', 'agy', '--version', '3.0.2', '--dry-run'], {
    encoding: 'utf8',
  });
  assert.match(dry, /releases\/download\/v3\.0\.2\//u);

  assert.throws(() => {
    execFileSync('bash', [installer, '--platform'], { stdio: 'pipe' });
  });

  const fakeHome = await mkdtemp(join(tmpdir(), 'ms-r1-home-'));
  try {
    const managedDir = join(fakeHome, '.gemini', 'config', 'plugins', 'model-scheduler');
    await mkdir(managedDir, { recursive: true });
    await writeFile(join(managedDir, '.marketplace-managed'), '1', 'utf8');
    let errText = '';
    try {
      execFileSync('bash', [installer, '--platform', 'agy', '--version', '3.0.2'], {
        env: { ...process.env, HOME: fakeHome },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      errText = String(err.stderr || err.stdout || err.message);
    }
    assert.match(errText, /marketplace-managed/iu);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});
