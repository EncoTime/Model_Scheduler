import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { syncDeployedTriggers } from '../scripts/build.mjs';
import { AgyQuotaCache, parseAgyUsageJson } from '#core/agy-quota.mjs';
import { CliManager, compareSemver, locateCliBinary } from '#core/cli-manager.mjs';
import {
  captureGitBaseline,
  computeGitChangesSinceBaseline,
  parsePorcelainZ,
} from '#core/git-handoff.mjs';
import { createSchedulerServer } from '#agy/index.mjs';
import { PluginLogger } from '#core/logger.mjs';
import { ModelRouter } from '#core/router.mjs';
import { buildAgyIsolatedEnv } from '#core/runners/base.mjs';
import { extractOpencodeOutput } from '#core/runners/opencode-runner.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { syncSkillTriggers } from '#agy/triggers.mjs';
import { PluginUpdater } from '#agy/updater.mjs';
import { createZipBuffer } from '#agy/zip-util.mjs';

const execFileAsync = promisify(execFile);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundledServerPath = join(rootDir, 'dist', 'plugin', 'server', 'index.mjs');

test('agy-quota never inflates 0.5% to 50% or null used_percent to 100%, and preserves good cache on transient failure', async () => {
  const rows = parseAgyUsageJson(
    JSON.stringify({
      quotas: [
        { group: 'Gemini Models', window: '5h', remaining_percent: 0.5 },
        { group: 'Claude Models', window: '5h', used_percent: null },
      ],
    }),
  );
  const gemini = rows.find((g) => g.group === 'Gemini Models');
  const claude = rows.find((g) => g.group === 'Claude Models');
  assert.equal(gemini.minRemainingPercent, 1); // Math.round(0.5), NOT 50!
  assert.equal(claude.minRemainingPercent, null); // NOT 100!

  let callNum = 0;
  const cache = new AgyQuotaCache(async () => {
    callNum++;
    if (callNum === 1) {
      return { ok: true, groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }], error: '' };
    }
    return { ok: false, groups: [], error: 'temporary CLI timeout' };
  });

  const first = await cache.getQuota({ forceRefresh: true });
  assert.equal(first.ok, true);
  assert.equal(first.groups[0].minRemainingPercent, 80);

  // Force refresh after transient failure keeps last-known-good groups
  cache.snapshot.fetchedAtMs = Date.now() - 20_000;
  const second = await cache.getQuota({ forceRefresh: true });
  assert.equal(second.ok, true);
  assert.equal(second.groups[0].minRemainingPercent, 80);
  assert.equal(second.lastError, 'temporary CLI timeout');
});

test('compareSemver respects SemVer 2.0.0 pre-release precedence', () => {
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compareSemver('0.3.0', '0.3.0-rc.3'), 1);
  assert.equal(compareSemver('1.0.0-rc.2', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2'), 1);
  assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
});

test('store backs up corrupt secrets.json, blocks prototype pollution, and imports cross-OS & scheme-less backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-audit-'));
  try {
    // 1. Corrupt secrets.json gets preserved as .corrupt.<ts> backup instead of silent wipe
    await writeFile(join(dir, 'secrets.json'), '{not-valid-json', 'utf8');
    const store = new SchedulerStore(dir);
    await store.init();
    const files = await readdir(dir);
    assert.ok(files.some((f) => f.startsWith('secrets.json.corrupt.')));

    // 2. Scheme-less baseUrl exports and re-imports cleanly
    const prov = await store.addProvider({ name: 'MyRelay', baseUrl: 'relay.example.com/v1', wireApi: 'chat' });
    const backup = store.exportSafeConfig('1.0.0');
    await store.importSafeConfig(backup, { currentPluginVersion: '1.0.0' });
    assert.equal(store.config.providers[prov.id].baseUrl, 'relay.example.com/v1');

    // 3. Cross-OS backup (Windows paths on POSIX, POSIX paths on Windows) imports cleanly and resets foreign-OS paths
    const crossBackup = structuredClone(backup);
    crossBackup.config.cliPaths.codex = process.platform === 'win32' ? '/opt/homebrew/bin/codex' : 'X:\\Tools\\codex.cmd';
    crossBackup.config.logging.dir = process.platform === 'win32' ? '/var/log/ms' : 'X:\\mock-logs\\ms';
    await store.importSafeConfig(crossBackup, { currentPluginVersion: '1.0.0' });
    assert.equal(store.config.cliPaths.codex, '');
    assert.equal(store.config.logging.dir, '');

    // 4. Prototype lookup & __proto__ attacks are rejected
    const protoSlotBackup = structuredClone(backup);
    protoSlotBackup.config.routing.plan.push({ id: 'bad', providerId: 'toString', model: '', label: 'Bad', enabled: true });
    await assert.rejects(
      () => store.importSafeConfig(protoSlotBackup, { currentPluginVersion: '1.0.0' }),
      /配置参数错误/u,
    );

    // 5. selectCandidateKeys({ advanceCursor: false }) does not advance round_robin cursor
    await store.updateProvider(prov.id, { rotationMode: 'round_robin' });
    await store.addKey(prov.id, { label: 'K1', secret: 'sk-key-one-111111' });
    await store.addKey(prov.id, { label: 'K2', secret: 'sk-key-two-222222' });
    const peek1 = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false });
    const peek2 = store.selectCandidateKeys(prov.id, Date.now(), { advanceCursor: false });
    assert.equal(peek1[0].label, peek2[0].label);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router resets stale failure on abort during retry loop and resets finalStatus after client_error failover', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-router-audit-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const p1 = await store.addProvider({ name: 'Prov1', baseUrl: 'https://cf.api.fan', wireApi: 'chat' });
    const p2 = await store.addProvider({ name: 'Prov2', baseUrl: 'https://api.example.com/v1', wireApi: 'chat' });
    await store.addKey(p1.id, { label: 'P1K1', secret: 'sk-p1-secret-123456' });
    await store.addKey(p2.id, { label: 'P2K1', secret: 'sk-p2-secret-123456' });
    await store.updateRouting({
      plan: [
        { id: 's1', providerId: p1.id, model: 'bad-model', label: 'Slot1', enabled: true, runner: 'http' },
        { id: 's2', providerId: p2.id, model: 'good-model', label: 'Slot2', enabled: true, runner: 'http' },
      ],
    });

    const fakeCliManager = { resolveExecutable: async () => null };
    const fakeAgyQuota = { getQuota: async () => ({ ok: true, groups: [] }) };

    // Case 1: Slot 1 fails with 404 model_not_found (client_error), Slot 2 fails with 429 (rate_limited)
    // finalStatus MUST be 'failed', NOT 'client_error'
    const router1 = new ModelRouter({
      store,
      cliManager: fakeCliManager,
      agyQuotaCache: fakeAgyQuota,
      customRunners: {
        http: async ({ model }) => {
          if (model === 'bad-model') {
            return { ok: false, status: 404, error: 'model_not_found', stderr: '404 model_not_found', stdout: '', durationMs: 5 };
          }
          return { ok: false, status: 429, error: 'Too Many Requests', stderr: '429 Too Many Requests', stdout: '', durationMs: 5 };
        },
      },
    });
    const res1 = await router1.execute({ stage: 'plan', prompt: 'test' });
    assert.equal(res1.status, 'failed');

    // Case 2: PackyCode endpoint failover triggered on attempt 1, then user cancels before attempt 2 settles
    // Must classify as 'aborted' (NOT transient_network) and NOT penalize the key
    store.clearProviderCooldown(p1.id);
    await store.updateKeyMeta(p1.id, store.secrets.keys[p1.id][0].id, { resetState: true });
    let calls = 0;
    const router2 = new ModelRouter({
      store,
      cliManager: fakeCliManager,
      agyQuotaCache: fakeAgyQuota,
      customRunners: {
        http: async () => {
          calls++;
          if (calls === 1) {
            // Abort immediately right after returning transient network error on primary endpoint
            return { ok: false, status: 503, error: '503 Service Unavailable', stderr: '503', stdout: '', durationMs: 5 };
          }
          router2.cancelActiveRun();
          return { ok: false, aborted: true, error: 'Process aborted by user', stderr: '', stdout: '', durationMs: 5 };
        },
      },
    });
    const res2 = await router2.execute({ stage: 'plan', prompt: 'test', preferredProvider: p1.id });
    assert.equal(res2.status, 'aborted');
    assert.equal(store.secrets.keys[p1.id][0].cooldownUntil, null);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('PluginLogger reads >64 KiB Chinese UTF-8 JSONL tail without multi-byte boundary corruption', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-log-utf8-'));
  try {
    const logger = new PluginLogger({ defaultDir: dir });
    // Write ~90 KiB of CJK log entries so multiple 64 KiB reverse chunks cross UTF-8 characters
    const payload = '测试多字节字符边界零乱码🚀'.repeat(12);
    for (let i = 0; i < 260; i++) {
      logger.info('plugin', `ev.${i}`, `第${i}条:${payload}`);
    }
    await logger.flush();
    const res = await logger.readRecent({ limit: 260 });
    assert.equal(res.entries.length, 260);
    for (const entry of res.entries) {
      assert.ok(!entry.msg.includes('\uFFFD'), `Found UTF-8 corruption in entry: ${entry.event}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PluginUpdater extracts pure-JS release zip with SHA-256 verification and preserves custom SKILL.md triggers', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-upd-e2e-'));
  try {
    const dataDir = join(work, 'data');
    const pluginRoot = join(work, 'plugin');
    await mkdir(join(pluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });
    await writeFile(
      join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'),
      '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n',
      'utf8',
    );

    const store = new SchedulerStore(dataDir);
    await store.init();
    await store.addTrigger('三模型调度');

    const newZip = createZipBuffer([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ name: 'model-scheduler', version: '1.0.2' })) },
      { name: 'server/index.mjs', data: Buffer.from('export const ok = true;\n') },
      { name: 'ui/app.html', data: Buffer.from('<!doctype html><html></html>') },
      {
        name: 'skills/tri-model-workflow/SKILL.md',
        data: Buffer.from('---\nname: tri-model-workflow\ndescription: "stock"\n---\n\n# Updated Body\n'),
      },
    ]);
    const zipHash = createHash('sha256').update(newZip).digest('hex');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.0.2',
            html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v1.0.2',
            assets: [
              {
                name: 'model-scheduler-plugin.zip',
                browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.0.2/model-scheduler-plugin.zip',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url: 'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.0.2/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (s.endsWith('SHA256SUMS.txt')) {
        return new Response(`${zipHash}  model-scheduler-plugin.zip\n`, { status: 200 });
      }
      if (s.endsWith('model-scheduler-plugin.zip')) {
        return new Response(newZip, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    try {
      const updater = new PluginUpdater({
        currentVersion: '1.0.1',
        pluginRoot,
        store,
        listPluginsImpl: async () => [{ name: 'model-scheduler', source: 'local', path: pluginRoot }],
      });
      await updater._runUpdateJob();
      assert.equal(updater.job.state, 'succeeded');
      assert.equal(existsSync(join(pluginRoot, 'server', 'index.mjs')), true);
      const syncedSkill = await readFile(join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'), 'utf8');
      assert.ok(syncedSkill.includes('三模型调度'), 'Custom triggers must be immediately re-synced after hot update');
      assert.ok(syncedSkill.includes('# Updated Body'));
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('bundled MCP server returns accurate bulk_import addedCount, validates workspacePath, and exposes diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-mcp-audit-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundledServerPath, `--data_dir=${dir}`],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'audit-client', version: '1.0.0' });
  try {
    await client.connect(transport);

    // 1. Add provider + test bulk_import addedCount / skippedCount
    const addProv = await client.callTool({
      name: 'app_add_provider',
      arguments: { templateId: 'deepseek', name: 'DeepSeek' },
    });
    const pid = addProv.structuredContent.provider.id;
    const bulk1 = await client.callTool({
      name: 'app_manage_keys',
      arguments: { providerId: pid, action: 'bulk_import', rawText: 'K1,sk-ds-1111111111\nK2,sk-ds-2222222222' },
    });
    assert.equal(bulk1.structuredContent.addedCount, 2);
    assert.equal(bulk1.structuredContent.skippedCount, 0);

    // Re-importing same keys returns addedCount: 0 (NOT pool length 2!)
    const bulk2 = await client.callTool({
      name: 'app_manage_keys',
      arguments: { providerId: pid, action: 'bulk_import', rawText: 'K1,sk-ds-1111111111' },
    });
    assert.equal(bulk2.structuredContent.addedCount, 0);
    assert.equal(bulk2.structuredContent.skippedCount, 1);

    // 2. Invalid workspacePath returns client_error instead of CLI_MISSING
    const badWs = await client.callTool({
      name: 'run_detail_plan',
      arguments: { task: 'test', workspacePath: join(dir, 'nonexistent-dir') },
    });
    assert.equal(badWs.isError, true);
    assert.equal(badWs.structuredContent.status, 'client_error');

    // 3. get_routing_summary & app_get_diagnostics succeed cleanly
    const sum = await client.callTool({ name: 'get_routing_summary', arguments: {} });
    assert.equal(sum.isError, undefined);
    const diag = await client.callTool({ name: 'app_get_diagnostics', arguments: {} });
    assert.equal(diag.isError, undefined);
    assert.ok(!JSON.stringify(diag.structuredContent).includes('sk-ds-1111111111'));

    // 4. Unknown CLI ID in app_cli_detect returns clean errResult (never throws uncaught)
    const badCli = await client.callTool({ name: 'app_cli_detect', arguments: { cliId: 'nonexistent-cli' } });
    assert.equal(badCli.isError, true);
  } finally {
    await client.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('parsePorcelainZ handles NUL-delimited renames/copies, CJK paths, and literal " -> " names', () => {
  const raw = [
    'R  renamed-new.txt',
    'renamed-old.txt',
    'C  copied-new.txt',
    'copied-old.txt',
    ' R spaced-rename.txt',
    'spaced-old.txt',
    ' M 中文 文件.txt',
    '?? weird -> name.txt',
    'A  normal.txt',
    '',
  ].join('\0');
  const map = parsePorcelainZ(raw);
  assert.deepEqual(Object.fromEntries(map), {
    'renamed-new.txt': 'R ',
    'copied-new.txt': 'C ',
    'spaced-rename.txt': ' R',
    '中文 文件.txt': ' M',
    'weird -> name.txt': '??',
    'normal.txt': 'A ',
  });
  assert.equal(map.has('renamed-old.txt'), false);
  assert.equal(map.has('copied-old.txt'), false);
  assert.equal(map.has('spaced-old.txt'), false);
});

test('captureGitBaseline hashes all dirty files beyond 200 and detects later edits to file #205+', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-git-handoff-many-'));
  try {
    await execFileAsync('git', ['init'], { cwd: work });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: work });
    await writeFile(join(work, 'seed.txt'), 'seed\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: work });
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: work });

    const total = 210;
    for (let i = 0; i < total; i++) {
      await writeFile(join(work, `dirty-${String(i).padStart(3, '0')}.txt`), `v1-${i}\n`, 'utf8');
    }
    const baseline = await captureGitBaseline(work);
    assert.equal(baseline.isGitRepo, true);
    assert.equal(baseline.preExistingFiles.length, total);
    assert.equal(Object.keys(baseline.preExistingHashes).length, total);

    // Modify files beyond the old 200-file truncation boundary.
    const lateA = `dirty-${String(204).padStart(3, '0')}.txt`;
    const lateB = `dirty-${String(209).padStart(3, '0')}.txt`;
    await writeFile(join(work, lateA), 'v2-204\n', 'utf8');
    await writeFile(join(work, lateB), 'v2-209\n', 'utf8');

    const diff = await computeGitChangesSinceBaseline(work, baseline);
    assert.ok(diff.newlyChangedFiles.includes(lateA));
    assert.ok(diff.newlyChangedFiles.includes(lateB));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('app quota cache-hit refresh does not duplicate logs and app_get_state can omit loggingMeta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-mcp-quota-dedup-'));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await writeFile(
    join(dir, 'quota-cache.json'),
    JSON.stringify({
      schemaVersion: 1,
      agyQuota: {
        ok: true,
        groups: [{ group: 'Gemini Models', windows: [], minRemainingPercent: 80 }],
        fetchedAt: nowIso,
        fetchedAtMs: nowMs,
        error: '',
      },
      opencodeQuota: {
        ok: true,
        windows: [{ id: 'rolling', status: 'ok', usedPercent: 10, remainingPercent: 90, resetsAt: null }],
        errorCode: '',
        error: '',
        fetchedAt: nowIso,
      },
      providerQuotas: {},
    }),
    'utf8',
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundledServerPath, `--data_dir=${dir}`],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'quota-audit-client', version: '1.0.0' });
  try {
    await client.connect(transport);

    const agyHit = await client.callTool({
      name: 'app_refresh_agy_quota',
      arguments: { forceRefresh: false },
    });
    assert.equal(agyHit.isError, undefined);
    const ocHit = await client.callTool({
      name: 'app_refresh_opencode_quota',
      arguments: { forceRefresh: false },
    });
    assert.equal(ocHit.isError, undefined);

    const light = await client.callTool({
      name: 'app_get_state',
      arguments: { refreshClis: false, includeStatic: false, includeLoggingMeta: false },
    });
    assert.equal(light.isError, undefined);
    assert.ok(light.structuredContent?.config?.providers?.agy);
    assert.equal(light.structuredContent?.providerTemplates, undefined);
    assert.equal('loggingMeta' in (light.structuredContent || {}), false);

    // Flush pending logger writes via default getStats path, then inspect runtime log file.
    const full = await client.callTool({ name: 'app_get_state', arguments: { refreshClis: false } });
    assert.equal(full.isError, undefined);
    assert.ok(full.structuredContent?.loggingMeta);

    const logDir = join(dir, 'logs');
    const files = (await readdir(logDir)).filter((f) => f.endsWith('.jsonl'));
    const entries = [];
    for (const f of files) {
      const text = await readFile(join(logDir, f), 'utf8');
      for (const line of text.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          // ignore partial line
        }
      }
    }
    const quotaEvents = entries.filter((e) => String(e.event || '').startsWith('quota.'));
    assert.equal(
      quotaEvents.some((e) => e.event === 'quota.agy.refresh' || e.event === 'quota.opencode.refresh'),
      false,
      `cache-hit refresh must not emit quota.*.refresh logs: ${JSON.stringify(quotaEvents)}`,
    );
  } finally {
    await client.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('cli-manager PATH splitting honors overridden platform (linux ":" vs win32 ";")', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-path-platform-'));
  try {
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    const linuxBin = join(dirB, 'codex');
    await writeFile(linuxBin, '#!/bin/sh\n', { encoding: 'utf8', mode: 0o755 });
    const linuxHit = locateCliBinary('codex', {
      env: { PATH: `${dirA}:${dirB}` },
      home: root,
      platform: 'linux',
      execPath: join(root, 'node'),
    });
    assert.equal(linuxHit?.displayPath, linuxBin);

    const winBin = join(dirB, 'codex.exe');
    await writeFile(winBin, '', 'utf8');
    const winHit = locateCliBinary('codex', {
      env: { Path: `${dirA};${dirB}` },
      home: root,
      platform: 'win32',
      execPath: join(root, 'node.exe'),
    });
    assert.equal(winHit?.displayPath, winBin);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildAgyIsolatedEnv sets MODEL_SCHEDULER_NO_SKILL_SYNC=1 by default', () => {
  assert.equal(buildAgyIsolatedEnv({}, {}).MODEL_SCHEDULER_NO_SKILL_SYNC, '1');
  assert.equal(buildAgyIsolatedEnv().MODEL_SCHEDULER_NO_SKILL_SYNC, '1');
});

test('startup trigger sync from an antigravity-cli dataDir never clobbers Desktop custom triggers in SKILL.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-agy-skill-guard-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  try {
    const pluginRoot = join(root, 'plugin');
    const dataDirA = join(root, 'desktop-data');
    const dataDirB = join(root, 'cli-data');
    const skillPath = join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md');
    await mkdir(join(pluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });
    await writeFile(skillPath, '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n', 'utf8');

    // Desktop dataDir has a custom trigger and syncs it into shared SKILL.md.
    const desktopStore = new SchedulerStore(dataDirA);
    await desktopStore.init();
    await desktopStore.addTrigger('自定义调度');
    await syncSkillTriggers(pluginRoot, desktopStore.config.triggers);
    const desktopSkill = await readFile(skillPath, 'utf8');
    assert.ok(desktopSkill.includes('自定义调度'));

    // antigravity-cli dataDir has only default triggers; booting against the shared pluginRoot
    // must leave Desktop's SKILL.md byte-for-byte untouched both with and without the env guard.
    delete process.env.MODEL_SCHEDULER_DEPTH;
    for (const noSync of [undefined, '1']) {
      if (noSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
      else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = noSync;

      await createSchedulerServer({ dataDir: dataDirB, pluginRoot });
      const after = await readFile(skillPath, 'utf8');
      assert.equal(after, desktopSkill, `SKILL.md must stay byte-for-byte unchanged (NO_SKILL_SYNC=${noSync ?? 'unset'})`);
      assert.ok(after.includes('自定义调度'));
    }
  } finally {
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(root, { recursive: true, force: true });
  }
});

test('app_manage_triggers set_mode persists global mode, syncs SKILL.md, logs, and survives sync failures', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-trigger-mode-mcp-'));
  try {
    const dataDir = join(work, 'data');
    const pluginRoot = join(work, 'plugin');
    const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
    const skillPath = join(skillDir, 'SKILL.md');
    await mkdir(skillDir, { recursive: true });
    await writeFile(skillPath, '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n', 'utf8');

    const instance = await createSchedulerServer({
      dataDir,
      pluginRoot,
      listPluginsImpl: async () => ({ ok: true, plugins: [] }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'trigger-mode-test', version: '1.0.0' });
    try {
      await Promise.all([instance.server.connect(serverTransport), client.connect(clientTransport)]);
      const res = await client.callTool({
        name: 'app_manage_triggers',
        arguments: { action: 'set_mode', mode: 'global' },
      });
      assert.equal(res.isError, undefined);
      assert.equal(res.structuredContent.ok, true);
      assert.equal(res.structuredContent.config.triggerMode, 'global');
      assert.equal(res.structuredContent.triggersSync.synced, true);
      assert.equal(instance.store.config.triggerMode, 'global');
      assert.equal(instance.store.config.triggers.length, 1);

      const saved = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'));
      assert.equal(saved.triggerMode, 'global');
      const skill = await readFile(skillPath, 'utf8');
      assert.ok(skill.includes('Global Mode active'));
      assert.ok(skill.includes('# Body'));

      await instance.logger.flush();
      const recent = await instance.logger.readRecent({ limit: 100 });
      const modeLog = recent.entries.find((e) => e.event === 'triggers.mode_changed');
      assert.ok(modeLog, 'triggers.mode_changed must be logged');
      assert.equal(modeLog.meta.prevMode, 'keywords');
      assert.equal(modeLog.meta.mode, 'global');
      assert.equal(modeLog.meta.synced, true);
    } finally {
      await client.close().catch(() => {});
      await instance.server.close().catch(() => {});
    }

    // A read-only / unwritable SKILL.md path must not fail the persisted mode change.
    const dataDirReadOnly = join(work, 'data-readonly');
    const brokenPluginRoot = join(work, 'plugin-broken');
    await mkdir(join(brokenPluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'), { recursive: true });
    const instance2 = await createSchedulerServer({
      dataDir: dataDirReadOnly,
      pluginRoot: brokenPluginRoot,
      listPluginsImpl: async () => ({ ok: true, plugins: [] }),
    });
    const [clientTransport2, serverTransport2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: 'trigger-mode-test-readonly', version: '1.0.0' });
    try {
      await Promise.all([instance2.server.connect(serverTransport2), client2.connect(clientTransport2)]);
      const res2 = await client2.callTool({
        name: 'app_manage_triggers',
        arguments: { action: 'set_mode', mode: 'global' },
      });
      assert.equal(res2.isError, undefined);
      assert.equal(res2.structuredContent.ok, true);
      assert.equal(res2.structuredContent.config.triggerMode, 'global');
      assert.equal(res2.structuredContent.triggersSync.synced, false);
      assert.ok(Array.isArray(res2.structuredContent.triggersSync.activePhrases));
      assert.equal(instance2.store.config.triggerMode, 'global');
      const saved2 = JSON.parse(await readFile(join(dataDirReadOnly, 'config.json'), 'utf8'));
      assert.equal(saved2.triggerMode, 'global');
    } finally {
      await client2.close().catch(() => {});
      await instance2.server.close().catch(() => {});
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('Desktop global trigger mode is not clobbered by antigravity-cli default startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-global-skill-guard-'));
  const prevNoSync = process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  try {
    delete process.env.MODEL_SCHEDULER_DEPTH;
    delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;

    const pluginRoot = join(root, 'plugin');
    const desktopDataDir = join(root, 'desktop-data');
    const cliDataDir = join(root, 'cli-data');
    const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
    const skillPath = join(skillDir, 'SKILL.md');
    await mkdir(skillDir, { recursive: true });
    await writeFile(skillPath, '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n', 'utf8');

    const desktopStore = new SchedulerStore(desktopDataDir);
    await desktopStore.init();
    await desktopStore.updateTriggerMode('global');

    // Desktop global startup sync writes the Global Mode description into shared SKILL.md.
    await createSchedulerServer({
      dataDir: desktopDataDir,
      pluginRoot,
      listPluginsImpl: async () => ({ ok: true, plugins: [] }),
    });
    const desktopSkill = await readFile(skillPath, 'utf8');
    assert.ok(desktopSkill.includes('Global Mode active'));
    assert.ok(!desktopSkill.includes('Trigger ONLY'));

    // antigravity-cli default dataDir (keywords mode + default phrases) must not overwrite it.
    const cliStore = new SchedulerStore(cliDataDir);
    await cliStore.init();
    assert.equal(cliStore.config.triggerMode, 'keywords');
    await createSchedulerServer({
      dataDir: cliDataDir,
      pluginRoot,
      listPluginsImpl: async () => ({ ok: true, plugins: [] }),
    });
    const after = await readFile(skillPath, 'utf8');
    assert.equal(after, desktopSkill, 'CLI default startup must not clobber Desktop Global Mode SKILL.md');
    assert.ok(after.includes('Global Mode active'));
  } finally {
    if (prevNoSync === undefined) delete process.env.MODEL_SCHEDULER_NO_SKILL_SYNC;
    else process.env.MODEL_SCHEDULER_NO_SKILL_SYNC = prevNoSync;
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(root, { recursive: true, force: true });
  }
});

test('syncDeployedTriggers preserves custom trigger phrases in deployed SKILL.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-deploy-triggers-'));
  try {
    const pluginDir = join(root, 'plugin');
    const dataDir = join(root, 'data');
    const skillPath = join(pluginDir, 'skills', 'tri-model-workflow', 'SKILL.md');
    await mkdir(join(pluginDir, 'skills', 'tri-model-workflow'), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(skillPath, '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n', 'utf8');
    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggers: [
          { id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true },
          { id: 'trg-custom', phrase: '自定义调度', enabled: true },
        ],
      }),
      'utf8',
    );

    const first = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(first.synced, true);
    assert.equal(first.changed, true);
    const updated = await readFile(skillPath, 'utf8');
    assert.ok(updated.includes('自定义调度'));

    const second = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(second.synced, true);
    assert.equal(second.changed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('syncDeployedTriggers preserves triggerMode global even with default or absent phrases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-deploy-global-'));
  try {
    const pluginDir = join(root, 'plugin');
    const dataDir = join(root, 'data');
    const skillDir = join(pluginDir, 'skills', 'tri-model-workflow');
    const skillPath = join(skillDir, 'SKILL.md');
    const stockSkill = '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n';
    await mkdir(skillDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    // Global mode with only the default built-in phrase still gets synced.
    await writeFile(skillPath, stockSkill, 'utf8');
    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true }],
      }),
      'utf8',
    );
    const first = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(first.synced, true);
    assert.equal(first.changed, true);
    const globalSkill = await readFile(skillPath, 'utf8');
    assert.ok(globalSkill.includes('Global Mode active'));
    assert.ok(!globalSkill.includes('Trigger ONLY'));
    const second = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(second.synced, true);
    assert.equal(second.changed, false);

    // Global mode with triggers absent must not early-return either.
    await writeFile(skillPath, stockSkill, 'utf8');
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({ triggerMode: 'global' }), 'utf8');
    const third = await syncDeployedTriggers(pluginDir, dataDir);
    assert.equal(third.synced, true);
    assert.equal(third.changed, true);
    assert.ok((await readFile(skillPath, 'utf8')).includes('Global Mode active'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginUpdater hot-update preserves triggerMode global in re-synced SKILL.md', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-upd-global-'));
  try {
    const dataDir = join(work, 'data');
    const pluginRoot = join(work, 'plugin');
    const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
    const skillPath = join(skillDir, 'SKILL.md');
    await mkdir(skillDir, { recursive: true });
    await writeFile(skillPath, '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n', 'utf8');

    const store = new SchedulerStore(dataDir);
    await store.init();
    await store.updateTriggerMode('global');

    const newZip = createZipBuffer([
      { name: 'plugin.json', data: Buffer.from(JSON.stringify({ name: 'model-scheduler', version: '1.0.2' })) },
      { name: 'server/index.mjs', data: Buffer.from('export const ok = true;\n') },
      { name: 'ui/app.html', data: Buffer.from('<!doctype html><html></html>') },
      {
        name: 'skills/tri-model-workflow/SKILL.md',
        data: Buffer.from('---\nname: tri-model-workflow\ndescription: "stock"\n---\n\n# Updated Body\n'),
      },
    ]);
    const zipHash = createHash('sha256').update(newZip).digest('hex');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.0.2',
            html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v1.0.2',
            assets: [
              {
                name: 'model-scheduler-plugin.zip',
                browser_download_url:
                  'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.0.2/model-scheduler-plugin.zip',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url:
                  'https://github.com/EncoTime/Model_Scheduler/releases/download/v1.0.2/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (s.endsWith('SHA256SUMS.txt')) {
        return new Response(`${zipHash}  model-scheduler-plugin.zip\n`, { status: 200 });
      }
      if (s.endsWith('model-scheduler-plugin.zip')) {
        return new Response(newZip, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    try {
      const updater = new PluginUpdater({
        currentVersion: '1.0.1',
        pluginRoot,
        store,
        listPluginsImpl: async () => [{ name: 'model-scheduler', source: 'local', path: pluginRoot }],
      });
      await updater._runUpdateJob();
      assert.equal(updater.job.state, 'succeeded');
      const syncedSkill = await readFile(skillPath, 'utf8');
      assert.ok(syncedSkill.includes('Global Mode active'), 'Global Mode must survive hot update');
      assert.ok(!syncedSkill.includes('Trigger ONLY'));
      assert.ok(syncedSkill.includes('# Updated Body'));
      assert.equal(store.config.triggerMode, 'global');
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('startup CLI detection failure is logged instead of swallowed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cli-detect-log-'));
  const originalDetectAll = CliManager.prototype.detectAll;
  CliManager.prototype.detectAll = async () => {
    throw new Error('synthetic startup detection boom');
  };
  try {
    const instance = await createSchedulerServer({ dataDir: dir, pluginRoot: join(dir, 'plugin') });
    await new Promise((r) => setTimeout(r, 20));
    await instance.logger.flush();
    const recent = await instance.logger.readRecent({ limit: 50 });
    const hit = recent.entries.find((e) => e.event === 'cli.detect.startup_failed');
    assert.ok(hit, 'startup CLI detection failure must be logged');
    assert.ok(String(hit.msg).includes('synthetic startup detection boom'));
  } finally {
    CliManager.prototype.detectAll = originalDetectAll;
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractOpencodeOutput accumulates multi-step tokens and rejects JSON-only empty text', () => {
  const ndjson = [
    JSON.stringify({ type: 'text', part: { text: 'Step 1 summary' } }),
    JSON.stringify({
      type: 'step_finish',
      part: { tokens: { input: 12000, output: 300, reasoning: 50, cache: { read: 4000, write: 200 } } },
    }),
    JSON.stringify({ type: 'text', part: { text: 'Step 2 final answer' } }),
    JSON.stringify({
      type: 'step_finish',
      part: { tokens: { input: 4524, output: 437, reasoning: 20, cache: { read: 1500, write: 0 } } },
    }),
  ].join('\n');
  const parsed = extractOpencodeOutput(ndjson);
  assert.equal(parsed.sawJson, true);
  assert.equal(parsed.text, 'Step 1 summary\nStep 2 final answer');
  assert.deepEqual(parsed.usage, {
    input_tokens: 16524,
    output_tokens: 737,
    cached_input_tokens: 5500,
    cache_write_input_tokens: 200,
    reasoning_output_tokens: 70,
  });

  const toolOnly = JSON.stringify({ type: 'tool_use', part: { tool: 'read' } });
  const emptyParsed = extractOpencodeOutput(toolOnly);
  assert.equal(emptyParsed.sawJson, true);
  assert.equal(emptyParsed.text, '');
});

test('packaged plugin manifest and Overview README are pure English without dead relative links', async () => {
  const manifest = JSON.parse(await readFile(join(rootDir, 'dist', 'plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.author?.email, 'CoffeeOwl@encotime.com');
  assert.equal(manifest.suggestedPrompts.length, 3);
  for (const prompt of manifest.suggestedPrompts) {
    assert.ok(prompt.includes('Model Scheduler'), `prompt missing trigger phrase: ${prompt}`);
    assert.equal(/[\u4e00-\u9fff]/u.test(prompt), false, `prompt must be pure English: ${prompt}`);
  }
  const readme = await readFile(join(rootDir, 'dist', 'plugin', 'README.md'), 'utf8');
  assert.equal(readme.includes('README.zh-CN.md'), false, 'packaged README must not have dead local README.zh-CN.md link');
  assert.equal(readme.includes('(./LICENSE)'), false, 'packaged README must not have dead local ./LICENSE link');
  assert.equal(readme.includes('./docs/images/'), false, 'packaged README must not have dead local ./docs/images/ link');
  assert.equal(readme.includes('./docs/GUIDE.md'), false, 'packaged README must not have dead local ./docs/GUIDE.md link');
  assert.equal(readme.includes('GUIDE.zh-CN.md'), false, 'packaged README must not have dead local GUIDE.zh-CN.md link');
  assert.equal(readme.includes('./docs/TEMPLATES.md'), false, 'packaged README must not have dead local ./docs/TEMPLATES.md link');
  assert.equal(readme.includes('TEMPLATES.zh-CN.md'), false, 'packaged README must not have dead local TEMPLATES.zh-CN.md link');
  assert.equal(existsSync(join(rootDir, 'dist', 'plugin', 'README.zh-CN.md')), false);
  assert.equal(existsSync(join(rootDir, 'dist', 'plugin', 'docs')), false);
});
