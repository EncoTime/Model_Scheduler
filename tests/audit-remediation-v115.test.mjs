import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import {
  collectVersionManagerNodeBins,
  locateCliBinary,
  planCliInstall,
} from '../src/server/cli-manager.mjs';
import { MAX_CONTENT_HASH_FILES } from '../src/server/git-handoff.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { isValidLogDir, PluginLogger } from '../src/server/logger.mjs';
import { runAgyTask, sweepStaleAgyTmp } from '../src/server/runners/agy-runner.mjs';
import { resolveHostDataSurface, SchedulerStore } from '../src/server/store.mjs';
import {
  buildSkillDescription,
  MAX_SKILL_DESCRIPTION_LENGTH,
} from '../src/server/triggers.mjs';
import { PluginUpdater } from '../src/server/updater.mjs';
import { createZipFromDirectory } from '../src/server/zip-util.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookPath = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

test('Multi-surface canonical dataDir (1A): unifies App/CLI/IDE paths, stamps surface+timestamps, and merges concurrent runs/keys/quotas safely', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'ms-home-1a-'));
  try {
    const appRaw = join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
    const cliRaw = join(fakeHome, '.gemini', 'antigravity-cli', 'plugin_data', 'model-scheduler');
    const ideRaw = join(fakeHome, '.gemini', 'antigravity-ide', 'plugin_data', 'model-scheduler');
    const customTestDir = join(fakeHome, 'custom-isolated-dir');

    const sApp = resolveHostDataSurface(appRaw, { env: {}, home: fakeHome, platform: 'darwin' });
    const sCli = resolveHostDataSurface(cliRaw, { env: {}, home: fakeHome, platform: 'darwin' });
    const sIde = resolveHostDataSurface(ideRaw, { env: {}, home: fakeHome, platform: 'darwin' });
    const sCustom = resolveHostDataSurface(customTestDir, { env: {}, home: fakeHome, platform: 'darwin' });

    assert.equal(sApp.hostSurface, 'app');
    assert.equal(sCli.hostSurface, 'cli');
    assert.equal(sIde.hostSurface, 'ide');
    assert.equal(sApp.canonicalDataDir, appRaw);
    assert.equal(sCli.canonicalDataDir, appRaw, 'CLI surface must converge to canonical App dataDir');
    assert.equal(sIde.canonicalDataDir, appRaw, 'IDE surface must converge to canonical App dataDir');
    assert.equal(sCustom.canonicalDataDir, customTestDir, 'Isolated test/custom --data_dir must remain untouched');

    // Initialize separate App and CLI store instances pointing to the shared canonical directory
    const appStore = new SchedulerStore(appRaw, { hostSurface: 'app' });
    await appStore.init();
    const prov = await appStore.addProvider({ templateId: 'deepseek' });
    await appStore.addKey(prov.id, { label: 'K1', secret: 'sk-first-key-1234567890' });

    const cliStore = new SchedulerStore(appRaw, { hostSurface: 'cli' });
    await cliStore.init();
    assert.ok(cliStore.config.providers[prov.id], 'CLI sees providers configured in App');
    const cliCand = cliStore.selectCandidateKeys(prov.id);
    assert.equal(cliCand.length, 1);

    // Concurrent App mutation (adds K2 & switches triggerMode) while CLI records runtime outcome on K1
    await appStore.addKey(prov.id, { label: 'K2', secret: 'sk-second-key-1234567890' });
    await appStore.updateTriggerMode('global');

    await cliStore.recordKeyOutcome(prov.id, cliCand[0].id, { ok: true, latencyMs: 123 });
    await cliStore.reloadIfChanged();
    await appStore.reloadIfChanged();

    assert.equal(cliStore.config.triggerMode, 'global', 'CLI hot-reloads updated config from App');
    const mergedKeys = appStore.getPublicKeys(prov.id);
    assert.equal(mergedKeys.length, 2, 'CLI runtime key update must NOT clobber newly added K2 from App');
    const k1After = mergedKeys.find((k) => k.label === 'K1');
    assert.equal(k1After?.successCount, 1);
    assert.equal(appStore.secrets._meta?.updatedBy, 'cli');
    assert.ok(Date.parse(appStore.secrets._meta?.updatedAt || '') > 0);

    // Concurrent appendRun from App and CLI must merge both runs and stamp hostSurface + completedAt
    await Promise.all([
      appStore.appendRun({
        id: 'run-app-1',
        stage: 'plan',
        status: 'succeeded',
        startedAt: '2026-12-21T01:00:00.000Z',
        durationMs: 1000,
        attempts: [],
      }),
      cliStore.appendRun({
        id: 'run-cli-1',
        stage: 'implement',
        status: 'succeeded',
        startedAt: '2026-12-21T01:00:01.000Z',
        durationMs: 2000,
        attempts: [],
      }),
    ]);
    await appStore.reloadIfChanged();
    const runs = appStore.getRuns();
    assert.equal(runs.length, 2, 'Neither App nor CLI run history entry may overwrite the other');
    const cliRun = runs.find((r) => r.id === 'run-cli-1');
    const appRun = runs.find((r) => r.id === 'run-app-1');
    assert.equal(cliRun?.hostSurface, 'cli');
    assert.equal(appRun?.hostSurface, 'app');
    assert.ok(cliRun?.completedAt);

    // Provenance sidecar sync-meta.json records updatedAt + updatedBy
    const syncMeta = JSON.parse(await readFile(join(appRaw, 'sync-meta.json'), 'utf8'));
    assert.ok(['app', 'cli'].includes(syncMeta.runs?.updatedBy));
    assert.equal(syncMeta.config?.updatedBy, 'app');

    // Quota cache merges newer timestamps across App and CLI instances
    const cacheFile = join(appRaw, 'quota-cache.json');
    const appQuota = new ProviderBalanceCache({ cacheFilePath: cacheFile, hostSurface: 'app' });
    const cliQuota = new ProviderBalanceCache({ cacheFilePath: cacheFile, hostSurface: 'cli' });
    appQuota.setAgyQuotaSnapshot({ ok: true, fetchedAt: '2026-12-21T02:00:00.000Z', groups: [] });
    await appQuota.flush();
    cliQuota.setOpencodeQuotaSnapshot({ ok: true, fetchedAt: '2026-12-21T02:01:00.000Z', windows: [] });
    await cliQuota.flush();
    const rawCache = JSON.parse(await readFile(cacheFile, 'utf8'));
    assert.equal(rawCache._meta?.updatedBy, 'cli');
    assert.equal(rawCache.agyQuota?.fetchedAt, '2026-12-21T02:00:00.000Z', 'CLI quota write must preserve App agyQuota');
    assert.equal(rawCache.opencodeQuota?.fetchedAt, '2026-12-21T02:01:00.000Z');

    // Logger stamps surface code and blocks sensitive system directories
    const logger = new PluginLogger({ defaultDir: join(appRaw, 'logs'), hostSurface: 'cli' });
    logger.info('plugin', 'test.surface', 'hello from cli');
    await logger.flush();
    const recent = await logger.readRecent({ limit: 5 });
    assert.equal(recent.entries[0]?.surface, 'cli');

    assert.equal(isValidLogDir('/etc', { platform: 'linux' }), false);
    assert.equal(isValidLogDir('/etc/nginx', { platform: 'linux' }), false);
    assert.equal(isValidLogDir('/usr/bin', { platform: 'darwin' }), false);
    assert.equal(isValidLogDir('/System/Library', { platform: 'darwin' }), false);
    assert.equal(isValidLogDir('C:\\Windows\\System32', { platform: 'win32' }), false);
    assert.equal(isValidLogDir('/tmp/project/.git/logs', { platform: 'linux' }), false);
    assert.equal(isValidLogDir('/Users/example/.ssh', { platform: 'darwin' }), false);
    assert.equal(isValidLogDir('/tmp/ms-safe-logs', { platform: 'linux' }), true);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('MCP CLI surface hardening: omits all 35+ app_* tools on cli surface and rejects headless CLI clients on app surface', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const work = await mkdtemp(join(tmpdir(), 'ms-mcp-cli-guard-'));
  try {
    // 1. CLI surface registers ONLY the 5 model-visible tools
    const cliSrv = await createSchedulerServer({ dataDir: join(work, 'd1'), hostSurface: 'cli' });
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: 'antigravity-cli', version: '1.6.1' });
    await Promise.all([cliSrv.server.connect(s1), client1.connect(c1)]);
    const cliTools = (await client1.listTools()).tools.map((t) => t.name);
    assert.deepEqual(
      cliTools.sort(),
      ['get_routing_summary', 'open_scheduler_console', 'poll_scheduler_run', 'run_code_implement', 'run_detail_plan'],
    );
    await client1.close();

    // 2. Even if app_* tools are registered, a headless CLI client without MCP Apps UI extension is blocked
    const appSrv = await createSchedulerServer({ dataDir: join(work, 'd2'), hostSurface: 'app' });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    const headlessClient = new Client({ name: 'antigravity-cli', version: '1.6.1' });
    await Promise.all([appSrv.server.connect(s2), headlessClient.connect(c2)]);
    const blocked = await headlessClient.callTool({ name: 'app_delete_provider', arguments: { providerId: 'x' } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /restricted to the Antigravity App UI console/u);
    await headlessClient.close();
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(work, { recursive: true, force: true });
  }
});

test('Hot updater prunes obsolete orphaned plugin files after successful zip update', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-updater-prune-'));
  const origFetch = globalThis.fetch;
  try {
    const pluginRoot = join(work, 'installed-plugin');
    const releaseSrc = join(work, 'release-src');
    await mkdir(join(pluginRoot, 'agents'), { recursive: true });
    await mkdir(join(pluginRoot, 'server'), { recursive: true });
    await mkdir(join(pluginRoot, 'ui'), { recursive: true });
    await mkdir(join(pluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });
    await writeFile(join(pluginRoot, 'agents', 'obsolete-legacy-agent.md'), '# legacy', 'utf8');
    await writeFile(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'model-scheduler', version: '1.1.4' }), 'utf8');

    // Build synthetic v1.1.5 release directory WITHOUT obsolete-legacy-agent.md
    await mkdir(join(releaseSrc, 'agents'), { recursive: true });
    await mkdir(join(releaseSrc, 'server'), { recursive: true });
    await mkdir(join(releaseSrc, 'ui'), { recursive: true });
    await mkdir(join(releaseSrc, 'skills', 'tri-model-workflow'), { recursive: true });
    await writeFile(join(releaseSrc, 'plugin.json'), JSON.stringify({ name: 'model-scheduler', version: '1.1.5' }), 'utf8');
    await writeFile(join(releaseSrc, 'mcp_config.json'), '{}', 'utf8');
    await writeFile(join(releaseSrc, 'server', 'index.mjs'), '// v1.1.5', 'utf8');
    await writeFile(join(releaseSrc, 'ui', 'app.html'), '<html></html>', 'utf8');
    await writeFile(join(releaseSrc, 'skills', 'tri-model-workflow', 'SKILL.md'), '---\nname: tri-model-workflow\ndescription: "ok"\n---\n', 'utf8');
    await writeFile(join(releaseSrc, 'agents', 'detail-planner.md'), '# active', 'utf8');

    const zipPath = join(work, 'model-scheduler-plugin.zip');
    const zipBuf = await createZipFromDirectory(releaseSrc, zipPath);
    const sha = createHash('sha256').update(zipBuf).digest('hex');

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.1.5',
            html_url: 'https://github.com/EncoTime/Model_Scheduler/releases/tag/v1.1.5',
            assets: [
              { name: 'model-scheduler-plugin.zip', browser_download_url: 'https://objects.githubusercontent.com/model-scheduler-plugin.zip' },
              { name: 'SHA256SUMS.txt', browser_download_url: 'https://objects.githubusercontent.com/SHA256SUMS.txt' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('SHA256SUMS.txt')) {
        return new Response(`${sha}  model-scheduler-plugin.zip\n`, { status: 200 });
      }
      return new Response(zipBuf, { status: 200 });
    };

    const store = new SchedulerStore(join(work, 'data'));
    await store.init();
    const updater = new PluginUpdater({
      currentVersion: '1.1.4',
      pluginRoot,
      store,
      listPluginsImpl: async () => [],
    });

    updater.startUpdate();
    for (let i = 0; i < 60 && updater.getState().job.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(updater.getState().job.state, 'succeeded', updater.getState().job.log);
    const remainingAgents = await readdir(join(pluginRoot, 'agents'));
    assert.deepEqual(remainingAgents, ['detail-planner.md'], 'Obsolete agent file must be pruned after hot update');
  } finally {
    globalThis.fetch = origFetch;
    await rm(work, { recursive: true, force: true });
  }
});

test('SKILL.md 1,024-char ceiling & read-only PLUGIN_ROOT SessionStart hook fallback for custom keywords', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-skill-budget-'));
  try {
    const store = new SchedulerStore(join(work, 'data'));
    await store.init();

    // Fill triggers up to the 1,024-char description ceiling and verify overflow is rejected
    let hitLimit = false;
    for (let i = 0; i < 19; i++) {
      try {
        await store.addTrigger(`custom-long-multilingual-trigger-phrase-number-${i}-abcdef`);
      } catch (err) {
        assert.match(err.message, /1024/u);
        hitLimit = true;
        break;
      }
    }
    assert.equal(hitLimit, true, 'Must enforce 1,024-character SKILL.md description ceiling before 20x60 overflow');
    const desc = buildSkillDescription(store.config.triggers, 'keywords');
    assert.ok(desc.length <= MAX_SKILL_DESCRIPTION_LENGTH, `desc length ${desc.length} must be <= 1024`);

    // Simulate read-only PLUGIN_ROOT where SKILL.md still only mentions "Model Scheduler"
    const roPluginRoot = join(work, 'ro-plugin');
    const dataDir = join(work, 'hook-data');
    await mkdir(join(roPluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(roPluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'),
      '---\nname: tri-model-workflow\ndescription: "Trigger ONLY on \\"Model Scheduler\\"."\n---\n',
      'utf8',
    );
    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'keywords',
        triggers: [
          { id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true },
          { id: 'trg-custom', phrase: '使用ms', enabled: true, builtin: false },
        ],
      }),
      'utf8',
    );

    const cleanEnv = { ...process.env, PLUGIN_DATA: dataDir, PLUGIN_ROOT: roPluginRoot };
    delete cleanEnv.MODEL_SCHEDULER_DEPTH;
    delete cleanEnv.MODEL_SCHEDULER_NO_SKILL_SYNC;
    delete cleanEnv.MODEL_SCHEDULER_DATA_DIR;

    const unsyncedRes = spawnSync(process.execPath, [hookPath], { env: cleanEnv, encoding: 'utf8', timeout: 5000 });
    assert.equal(unsyncedRes.status, 0);
    const parsed = JSON.parse(unsyncedRes.stdout);
    assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /使用ms/u);

    // Once SKILL.md already contains "使用ms", hook emits empty `{}` (zero redundant token cost)
    await writeFile(
      join(roPluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'),
      '---\nname: tri-model-workflow\ndescription: "Trigger ONLY on \\"Model Scheduler\\", \\"使用ms\\"."\n---\n',
      'utf8',
    );
    const syncedRes = spawnSync(process.execPath, [hookPath], { env: cleanEnv, encoding: 'utf8', timeout: 5000 });
    assert.equal(syncedRes.stdout, '{}\n');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('agy-runner omits --disable-slash-commands in Stage 2, keeps workspacePath 100% clean on >24KB prompts, and sweeps stale .agy-tmp', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-agy-clean-'));
  try {
    const fakeWorkspace = join(work, 'repo-workspace');
    const dataDir = join(work, 'plugin-data');
    await mkdir(fakeWorkspace, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const fakeAgy = join(work, 'fake-agy.mjs');
    await writeFile(
      fakeAgy,
      [
        'import { readdirSync } from "node:fs";',
        'const argv = process.argv.slice(2);',
        'const wsEntries = readdirSync(process.cwd());',
        'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: JSON.stringify({ argv, wsEntries }) }));',
      ].join('\n'),
      'utf8',
    );

    const res = await runAgyTask({
      executable: fakeAgy,
      prompt: 'P'.repeat(25_000),
      model: 'gemini-4-neon-high',
      workspacePath: fakeWorkspace,
      dataDir,
      stage: 'plan',
      timeoutSec: 30,
    });
    assert.equal(res.ok, true, res.error);
    const payload = JSON.parse(res.output);
    assert.ok(!payload.argv.includes('--disable-slash-commands'), 'Stage 2 plan must omit --disable-slash-commands so --mode plan takes effect');
    assert.ok(payload.argv.includes('--add-dir'), 'External prompt file must pass --add-dir');
    assert.ok(!payload.argv.includes('--effort'), 'Option 2A: agy-runner omits dead --effort flag');
    assert.deepEqual(payload.wsEntries, [], 'workspacePath must remain 100% clean without .ms-agy-prompt-* pollution');

    // Verify sweepStaleAgyTmp cleans >24h prompt directories
    const staleDir = join(dataDir, '.agy-tmp', 'prompt-old');
    await mkdir(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(staleDir, oldTime, oldTime);
    await sweepStaleAgyTmp(dataDir, 24 * 3600 * 1000);
    const left = await readdir(join(dataDir, '.agy-tmp'));
    assert.deepEqual(left, []);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('CLI detection covers nvm/fnm when falling back to bundled Node, Windows .claude/local, and git-handoff cap', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'ms-nvm-fnm-'));
  try {
    const nvmOld = join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
    const nvmNew = join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
    const fnmBin = join(fakeHome, '.local', 'share', 'fnm', 'node-versions', 'v24.1.0', 'installation', 'bin');
    await mkdir(nvmOld, { recursive: true });
    await mkdir(nvmNew, { recursive: true });
    await mkdir(fnmBin, { recursive: true });

    const bins = collectVersionManagerNodeBins({ env: {}, home: fakeHome, platform: 'darwin' });
    assert.equal(bins[0], nvmNew, 'Higher semver nvm Node bin must take precedence');
    assert.ok(bins.includes(fnmBin), 'fnm installation bin must be discovered');

    const fakeCodex = join(nvmNew, 'codex');
    await writeFile(fakeCodex, '#!/bin/sh\necho 1.0.0\n', 'utf8');
    await chmod(fakeCodex, 0o755);
    const hitDarwin = locateCliBinary('codex', {
      env: { PATH: '/usr/bin:/bin' },
      home: fakeHome,
      platform: 'darwin',
      execPath: '/Applications/Antigravity.app/Contents/Resources/node',
    });
    assert.equal(hitDarwin?.displayPath, fakeCodex);

    // Windows %USERPROFILE%\.claude\local\claude.exe
    const winClaudeDir = join(fakeHome, '.claude', 'local');
    await mkdir(winClaudeDir, { recursive: true });
    const winClaudeExe = join(winClaudeDir, 'claude.exe');
    await writeFile(winClaudeExe, 'MZ', 'utf8');
    const hitWin = locateCliBinary('claude', {
      env: { PATH: 'C:\\Windows\\System32' },
      home: fakeHome,
      platform: 'win32',
      execPath: 'C:\\Program Files\\Antigravity\\node.exe',
    });
    assert.equal(hitWin?.displayPath, winClaudeExe);

    // git-handoff file-count cap
    assert.equal(MAX_CONTENT_HASH_FILES, 1500);
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('100% of server Chinese messages translate in non-Chinese UI, THIRD_PARTY_NOTICES.md exists, and logo.png meets AGY padding & size spec', async () => {
  // 1. Scan all server modules line-by-line for Chinese string literals and ensure 0 remain untranslated in English UI
  const serverFiles = [];
  const walk = async (dir) => {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) await walk(p);
      else if (ent.name.endsWith('.mjs')) serverFiles.push(p);
    }
  };
  await walk(join(rootDir, 'src', 'server'));

  const zhLiteralRe = /(['"`])([^'"`\r\n]*[\u4e00-\u9fff][^'"`\r\n]*)\1/gu;
  const untranslated = [];
  for (const file of serverFiles) {
    const src = await readFile(file, 'utf8');
    for (const line of src.split(/\r?\n/u)) {
      if (/\/[^/\r\n]*[\u4e00-\u9fff][^/\r\n]*\/[dgimsuvy]*/u.test(line) && !/throw|Error|log|message|label/u.test(line)) {
        continue;
      }
      for (const m of line.matchAll(zhLiteralRe)) {
        const sample = m[2]
          .replace(/\\n/gu, '')
          .replace(/\$\{check\.latestVersion\}/gu, '1.1.5')
          .replace(/\$\{this\.currentVersion\}/gu, '1.1.4')
          .replace(/\$\{[^}]+\}/gu, 'sample');
        const out = translateServerMessage('en', sample);
        if (/[\u4e00-\u9fff]/u.test(out)) {
          untranslated.push(`${file}: ${m[2]} -> ${out}`);
        }
      }
    }
  }
  assert.deepEqual(untranslated, [], `Untranslated Chinese server messages:\n${untranslated.join('\n')}`);

  // 2. THIRD_PARTY_NOTICES.md covers MIT, BSD-3-Clause (fast-uri), and ISC (zod-to-json-schema)
  const notices = await readFile(join(rootDir, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.ok(notices.includes('@modelcontextprotocol/sdk'));
  assert.ok(notices.includes('@modelcontextprotocol/ext-apps'));
  assert.ok(notices.includes('fast-uri'));
  assert.ok(notices.includes('zod-to-json-schema'));

  // 3. Logo size (< 45 KiB) & 512x512 PNG header verification
  const logoPath = join(rootDir, 'plugin', 'assets', 'logo.png');
  const logoSt = await stat(logoPath);
  assert.ok(logoSt.size < 45 * 1024, `logo.png should be < 45 KiB, got ${logoSt.size} bytes`);
  const logoBuf = await readFile(logoPath);
  assert.equal(logoBuf.readUInt32BE(16), 512);
  assert.equal(logoBuf.readUInt32BE(20), 512);

  // 4. Existing script-installed agy upgrades via official-script on macOS even when brew exists
  const scriptAgyPlan = planCliInstall('agy', {
    located: { source: 'native', displayPath: '/Users/example/.local/bin/agy' },
    preferHomebrew: true,
    platform: 'darwin',
    brewExecutable: '/opt/homebrew/bin/brew',
    home: '/Users/example',
    env: { PATH: '/opt/homebrew/bin' },
  });
  assert.equal(scriptAgyPlan.mode, 'official-script');
});
