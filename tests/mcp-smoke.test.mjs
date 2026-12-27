import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { createSchedulerServer, PLUGIN_VERSION } from '../src/server/index.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bundledServer = join(rootDir, 'dist', 'plugin', 'server', 'index.mjs');

test('bundled MCP server boots over stdio, exposes 8-tab UI resource, and validates backup & language tools', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-smoke-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundledServer, `--data_dir=${dataDir}`],
  });
  const client = new Client({ name: 'smoke-test', version: '1.0.0' });

  try {
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(names.includes('open_scheduler_console'));
    assert.ok(names.includes('run_detail_plan'));
    assert.ok(names.includes('run_code_implement'));
    assert.ok(names.includes('poll_scheduler_run'));
    assert.ok(names.includes('app_get_state'));

    const consoleTool = toolsRes.tools.find((t) => t.name === 'open_scheduler_console');
    assert.equal(consoleTool._meta?.ui?.resourceUri, 'ui://model-scheduler/app.html');
    assert.ok(Array.isArray(consoleTool._meta?.['com.google.antigravity/ui']?.entrypoints));

    for (const toolName of ['run_detail_plan', 'run_code_implement']) {
      const runTool = toolsRes.tools.find((t) => t.name === toolName);
      assert.ok(runTool, `expected ${toolName} tool to be registered`);
      assert.ok(runTool.inputSchema?.properties?.sessionTitle, `${toolName} must define sessionTitle`);
      assert.ok(runTool.inputSchema?.properties?.conversationId, `${toolName} must define conversationId`);
    }

    for (const toolName of ['open_scheduler_console', 'get_routing_summary', 'poll_scheduler_run']) {
      const roTool = toolsRes.tools.find((t) => t.name === toolName);
      assert.ok(roTool, `expected ${toolName} tool to be registered`);
      assert.equal(roTool.annotations?.readOnlyHint, true, `${toolName} must advertise readOnlyHint=true`);
      assert.equal(roTool.annotations?.destructiveHint, false, `${toolName} must advertise destructiveHint=false`);
    }

    const planTool = toolsRes.tools.find((t) => t.name === 'run_detail_plan');
    assert.equal(planTool.annotations?.readOnlyHint, false);
    assert.equal(planTool.annotations?.destructiveHint, false);

    const implTool = toolsRes.tools.find((t) => t.name === 'run_code_implement');
    assert.equal(implTool.annotations?.readOnlyHint, false);
    assert.equal(implTool.annotations?.destructiveHint, true);

    const appOnlyTool = toolsRes.tools.find((t) => t.name === 'app_manage_keys');
    assert.deepEqual(appOnlyTool._meta?.ui?.visibility, ['app']);

    const resourcesRes = await client.listResources();
    const uiRes = resourcesRes.resources.find((r) => r.uri === 'ui://model-scheduler/app.html');
    assert.ok(uiRes);
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({ uri: 'ui://model-scheduler/app.html' });
    const html = readRes.contents[0]?.text || '';
    assert.ok(html.includes('Model Scheduler'));
    assert.ok(html.includes('data-tab="routing"'));
    assert.ok(html.includes('data-tab="providers"'));
    assert.ok(html.includes('data-tab="keys"'));
    assert.ok(html.includes('data-tab="clis"'));
    assert.ok(html.includes('data-tab="triggers"'));
    assert.ok(html.includes('data-tab="backup"'));
    assert.ok(html.includes('data-tab="runs"'));
    assert.ok(html.includes('data-tab="language"'));
    assert.ok(html.includes('语言/Language'));

    // open_scheduler_console returns compact payload to avoid flooding LLM context
    const consoleRes = await client.callTool({ name: 'open_scheduler_console', arguments: {} });
    assert.equal(consoleRes.structuredContent?.ok, true);
    assert.equal(consoleRes.structuredContent?.opened, true);
    assert.equal(consoleRes.structuredContent?.config, undefined);
    assert.equal(consoleRes.structuredContent?.providerTemplates, undefined);

    // poll_scheduler_run handles unknown runId cleanly
    const pollMiss = await client.callTool({ name: 'poll_scheduler_run', arguments: { runId: 'run-missing' } });
    assert.equal(pollMiss.isError, true);
    assert.equal(pollMiss.structuredContent?.status, 'not_found');

    const stateRes = await client.callTool({ name: 'app_get_state', arguments: {} });
    assert.ok(stateRes.structuredContent?.config?.providers?.agy);
    assert.deepEqual(Object.keys(stateRes.structuredContent.config.providers), ['agy']);
    assert.ok(Array.isArray(stateRes.structuredContent?.providerTemplates));
    assert.ok(stateRes.structuredContent.providerTemplates.length >= 15);
    assert.ok(stateRes.structuredContent?.clis?.dsh);

    const lightStateRes = await client.callTool({ name: 'app_get_state', arguments: { includeStatic: false } });
    assert.ok(lightStateRes.structuredContent?.config?.providers?.agy);
    assert.equal(lightStateRes.structuredContent?.providerTemplates, undefined);
    assert.equal(lightStateRes.structuredContent?.wireApiOptions, undefined);

    // Backup export + strict import validation (version & schema)
    const expRes = await client.callTool({ name: 'app_export_config', arguments: {} });
    const backup = expRes.structuredContent?.backup;
    assert.equal(backup?.format, 'model-scheduler-backup');
    assert.equal(backup?.pluginVersion, stateRes.structuredContent.pluginVersion);
    assert.ok(backup?.config?.providers?.agy);

    // Higher plugin version must be rejected with exact message
    const futureBackup = structuredClone(backup);
    futureBackup.pluginVersion = '9.9.9';
    const highVerRes = await client.callTool({
      name: 'app_import_config',
      arguments: { jsonText: JSON.stringify(futureBackup) },
    });
    assert.equal(highVerRes.isError, true);
    assert.equal(highVerRes.content?.[0]?.text, '低版本插件无法导入高版本插件配置');

    // Invalid JSON or invalid parameter must be rejected with exact message
    const badJsonRes = await client.callTool({
      name: 'app_import_config',
      arguments: { jsonText: '{broken json' },
    });
    assert.equal(badJsonRes.isError, true);
    assert.equal(badJsonRes.content?.[0]?.text, '配置参数错误');

    // Valid backup imports cleanly
    const okImpRes = await client.callTool({
      name: 'app_import_config',
      arguments: { jsonText: JSON.stringify(backup) },
    });
    assert.notEqual(okImpRes.isError, true);
    assert.equal(okImpRes.structuredContent?.ok, true);
    assert.ok(okImpRes.structuredContent?.config?.providers?.agy);

    // Language switch persists in config (all 6 supported languages)
    for (const lang of ['en', 'ko', 'ja', 'ru', 'la', 'zh']) {
      const langRes = await client.callTool({
        name: 'app_set_language',
        arguments: { language: lang },
      });
      assert.notEqual(langRes.isError, true);
      assert.equal(langRes.structuredContent?.config?.uiLanguage, lang);
    }

    // get_routing_summary prints per-stage pipeline concurrency without stale maxParallel Stage 3 header
    const saveRoutingRes = await client.callTool({
      name: 'app_save_routing',
      arguments: {
        routing: {
          planMode: 'parallel',
          implementMode: 'parallel',
          maxParallel: 2,
          planConcurrency: 3,
          implementConcurrency: 4,
        },
      },
    });
    assert.notEqual(saveRoutingRes.isError, true);
    assert.equal(saveRoutingRes.structuredContent?.routing?.planConcurrency, 3);
    assert.equal(saveRoutingRes.structuredContent?.routing?.implementConcurrency, 4);
    const routingSummaryRes = await client.callTool({ name: 'get_routing_summary', arguments: {} });
    const routingSummaryText = routingSummaryRes.content?.[0]?.text || '';
    assert.ok(routingSummaryText.includes('planConcurrency=3'));
    assert.ok(routingSummaryText.includes('implementConcurrency=4'));
    assert.ok(
      routingSummaryText.includes('[Stage 2 · Detail Planning Queue] (planMode=parallel, planConcurrency=3)'),
    );
    assert.ok(
      routingSummaryText.includes('[Stage 3 · Code Implementation Queue] (implementMode=parallel, implementConcurrency=4)'),
    );
    const stage3HeaderLine =
      routingSummaryText.split('\n').find((line) => line.includes('[Stage 3 · Code Implementation Queue]')) || '';
    assert.equal(stage3HeaderLine.includes('maxParallel'), false);
    assert.ok(routingSummaryText.includes('[Triggers] mode='));
    assert.ok(routingSummaryText.includes('[Configured Providers]'));
    assert.ok(routingSummaryText.includes('[Antigravity Quota]'));
    assert.ok(Array.isArray(routingSummaryRes.structuredContent?.providers));
    assert.ok(routingSummaryRes.structuredContent.providers.length >= 1);
  } finally {
    await client.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live MCP server exposes targetFiles boundary schema, rejects escaping paths, and compacts outOfScopeChangedFiles & persistenceWarnings', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-live-b1-'));
  const ws = join(dataDir, 'repo');
  await mkdir(join(ws, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: ws });

  const { server, store, router, cliManager } = await createSchedulerServer({ dataDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'live-b1-test', version: '1.0.0' });

  try {
    const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
    assert.equal(PLUGIN_VERSION, pkg.version);
    const provider = await store.addProvider({ templateId: 'openai', name: 'Live-Impl' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-live-mcp-11111111' });
    await store.updateRouting({
      implementMode: 'parallel',
      maxParallel: 2,
      plan: [],
      implement: [
        { id: 'live-1', providerId: provider.id, model: 'gpt-a', label: 'Live 1', enabled: true, runner: 'codex' },
      ],
    });
    cliManager.resolveExecutable = async (id) => ({ installed: true, executable: `/fake/${id}` });
    store.appendRun = async () => {
      const err = new Error('lock timeout');
      err.code = 'ELOCKTIMEOUT';
      throw err;
    };
    router.runners = {
      codex: async () => {
        await writeFile(join(ws, 'src', 'allowed.js'), 'export const ok = true;\n', 'utf8');
        for (let i = 0; i < 55; i++) {
          await writeFile(join(ws, 'src', `extra-${String(i).padStart(2, '0')}.js`), `export const x = ${i};\n`, 'utf8');
        }
        return { ok: true, output: 'implemented', durationMs: 5, exitCode: 0, stderr: '', stdout: '' };
      },
    };

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const toolsRes = await client.listTools();
    const implTool = toolsRes.tools.find((t) => t.name === 'run_code_implement');
    assert.ok(implTool);
    const targetDesc = implTool.inputSchema?.properties?.targetFiles?.description || '';
    assert.match(targetDesc, /workspace-contained/i);
    assert.match(targetDesc, /escaping paths outside workspacePath are rejected/i);

    const badRes = await client.callTool({
      name: 'run_code_implement',
      arguments: {
        task: 'escape test',
        spec: 'do nothing',
        workspacePath: ws,
        targetFiles: ['../outside.js'],
      },
    });
    assert.equal(badRes.isError, true);
    assert.equal(badRes.structuredContent?.status, 'client_error');

    const okRes = await client.callTool({
      name: 'run_code_implement',
      arguments: {
        task: 'scope test',
        spec: 'edit allowed.js',
        workspacePath: ws,
        targetFiles: ['src/allowed.js'],
      },
    });
    assert.notEqual(okRes.isError, true);
    const meta = okRes.structuredContent;
    assert.equal(meta?.ok, true);
    assert.equal(meta?.git?.outOfScopeChangedFileCount, 55);
    assert.equal(meta?.git?.outOfScopeChangedFiles?.length, 50);
    assert.equal(meta?.git?.outOfScopeChangedFilesTruncated, true);
    assert.ok(Array.isArray(meta?.persistenceWarnings));
    assert.match(meta.persistenceWarnings[0], /ELOCKTIMEOUT/);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live MCP server supports detach: true short-wait polling on run_detail_plan and run_code_implement', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-detach-'));
  const ws = join(dataDir, 'repo');
  await mkdir(ws, { recursive: true });
  const { server, store, router, cliManager } = await createSchedulerServer({ dataDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'live-detach-test', version: '1.0.0' });
  let releaseCurrent = null;

  try {
    const provider = await store.addProvider({ templateId: 'openai', name: 'Detach-Impl' });
    await store.addKey(provider.id, { label: 'KD', secret: 'sk-detach-11111111' });
    await store.updateRouting({
      planMode: 'serial',
      implementMode: 'serial',
      plan: [
        { id: 'det-plan', providerId: provider.id, model: 'gpt-a', label: 'Det Plan', enabled: true, runner: 'codex' },
      ],
      implement: [
        { id: 'det-impl', providerId: provider.id, model: 'gpt-a', label: 'Det Impl', enabled: true, runner: 'codex' },
      ],
    });
    cliManager.resolveExecutable = async (id) => ({ installed: true, executable: `/fake/${id}` });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const toolsRes = await client.listTools();
    for (const toolName of ['run_detail_plan', 'run_code_implement']) {
      const tool = toolsRes.tools.find((t) => t.name === toolName);
      assert.ok(tool, `${toolName} tool registered`);
      assert.ok(tool.inputSchema?.properties?.detach, `${toolName} exposes optional detach`);
      assert.equal(tool.inputSchema.properties.detach.type, 'boolean');
      assert.equal(Boolean(tool.inputSchema.required?.includes('detach')), false);
    }

    const makeBlockingRunner = () => {
      let release;
      let enteredResolve;
      const entered = new Promise((resolve) => {
        enteredResolve = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      releaseCurrent = release;
      return {
        entered,
        release,
        runner: async () => {
          enteredResolve();
          await released;
          return {
            ok: true,
            output: 'finished after detach',
            durationMs: 5,
            exitCode: 0,
            stderr: '',
            stdout: '',
          };
        },
      };
    };

    let block = makeBlockingRunner();
    router.runners = { codex: block.runner };
    const implStartedAt = Date.now();
    const implRes = await client.callTool({
      name: 'run_code_implement',
      arguments: {
        task: 'detach implement test',
        spec: 'do nothing slowly',
        workspacePath: ws,
        detach: true,
      },
    });
    const implElapsed = Date.now() - implStartedAt;
    await block.entered;
    assert.notEqual(implRes.isError, true);
    assert.equal(implRes.structuredContent?.status, 'running');
    assert.equal(implRes.structuredContent?.stage, 'implement');
    assert.equal(typeof implRes.structuredContent?.runId, 'string');
    assert.ok(implElapsed >= 1000 && implElapsed < 5000, `detach implement wait was ${implElapsed}ms`);
    block.release();
    releaseCurrent = null;
    const implDone = await router.waitForRun(implRes.structuredContent.runId, { waitMs: 0 });
    assert.equal(implDone.done, true);
    assert.equal(implDone.result.ok, true);

    block = makeBlockingRunner();
    router.runners = { codex: block.runner };
    const planStartedAt = Date.now();
    const planRes = await client.callTool({
      name: 'run_detail_plan',
      arguments: {
        task: 'detach plan test',
        workspacePath: ws,
        detach: true,
      },
    });
    const planElapsed = Date.now() - planStartedAt;
    await block.entered;
    assert.notEqual(planRes.isError, true);
    assert.equal(planRes.structuredContent?.status, 'running');
    assert.equal(planRes.structuredContent?.stage, 'plan');
    assert.equal(typeof planRes.structuredContent?.runId, 'string');
    assert.ok(planElapsed >= 1000 && planElapsed < 5000, `detach plan wait was ${planElapsed}ms`);
    block.release();
    releaseCurrent = null;
    const planDone = await router.waitForRun(planRes.structuredContent.runId, { waitMs: 0 });
    assert.equal(planDone.done, true);
    assert.equal(planDone.result.ok, true);
  } finally {
    releaseCurrent?.();
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live MCP server app_cancel_run rejects whitespace-only runId without cancelling active runs', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-cancel-blank-'));
  const ws = join(dataDir, 'repo');
  await mkdir(ws, { recursive: true });
  const { server, store, router } = await createSchedulerServer({ dataDir, hostSurface: 'app' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'live-cancel-blank-test', version: '1.0.0' });
  try {
    const provider = await store.addProvider({ templateId: 'openai', name: 'CancelBlank-MCP' });
    await store.addKey(provider.id, { label: 'K', secret: 'sk-cancel-blank-mcp-1111' });
    await store.updateRouting({
      planMode: 'serial',
      plan: [{ id: 'mcp-cb-1', providerId: provider.id, model: 'cb-m', label: 'CB', enabled: true, runner: 'http' }],
      implement: [],
    });
    let enteredResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    router.runners = {
      http: async ({ signal }) => {
        enteredResolve();
        if (signal.aborted) {
          return { ok: false, output: '', error: 'Task aborted by user.', aborted: true, durationMs: 1, exitCode: null, stderr: '', stdout: '' };
        }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return { ok: false, output: '', error: 'Task aborted by user.', aborted: true, durationMs: 1, exitCode: null, stderr: '', stdout: '' };
      },
    };
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const started = router.startRun({ stage: 'plan', prompt: 'blocked plan', workspacePath: ws });
    assert.equal(started.ok, true);
    await entered;

    for (const blankRunId of ['   ', '']) {
      const res = await client.callTool({
        name: 'app_cancel_run',
        arguments: { runId: blankRunId },
      });
      assert.equal(res.isError, true);
      assert.equal(res.structuredContent?.ok, false);
      assert.match(res.structuredContent?.error || res.content?.[0]?.text || '', /runId/i);
      assert.equal(router.activeRuns.get(started.runId)?.controller.signal.aborted, false);
    }

    const cancelled = await client.callTool({
      name: 'app_cancel_run',
      arguments: { runId: started.runId },
    });
    assert.notEqual(cancelled.isError, true);
    assert.equal(cancelled.structuredContent?.cancelled, true);
    const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
    assert.equal(waited.result.status, 'aborted');
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live MCP server app_import_config returns ok:true with warnings when post-import maintenance fails', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-import-warnings-'));
  const pluginRoot = join(dataDir, 'plugin');
  await mkdir(join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'), { recursive: true });
  const instance = await createSchedulerServer({
    dataDir,
    pluginRoot,
    hostSurface: 'app',
    listPluginsImpl: async () => ({ ok: true, plugins: [] }),
  });
  const { server, store, logger, updater } = instance;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'live-import-warnings-test', version: '1.0.0' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await updater.resolveInstallChannel().catch(() => {});
    updater._channelResolved = true;
    updater.installChannel = { managed: false, resolvedVia: 'default', source: 'local' };
    logger.rotateAndPrune = async () => {
      throw new Error('synthetic post-import maintenance boom');
    };
    const backup = store.exportSafeConfig(PLUGIN_VERSION);
    const res = await client.callTool({
      name: 'app_import_config',
      arguments: { jsonText: JSON.stringify(backup) },
    });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent?.ok, true);
    const warnings = res.structuredContent?.warnings;
    assert.ok(Array.isArray(warnings) && warnings.length > 0);
    assert.ok(warnings.some((w) => /synthetic post-import maintenance boom/i.test(w)));
    assert.ok(warnings.some((w) => /trigger synchronization/i.test(w)));
    assert.ok(res.structuredContent?.config?.providers?.agy);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('live MCP server locks mutating config tools while a run is active and unlocks after cancellation', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-config-lock-'));
  const ws = join(dataDir, 'repo');
  const pluginRoot = join(dataDir, 'plugin');
  await mkdir(ws, { recursive: true });
  await mkdir(join(pluginRoot, 'skills', 'tri-model-workflow'), { recursive: true });
  await writeFile(
    join(pluginRoot, 'skills', 'tri-model-workflow', 'SKILL.md'),
    '---\nname: tri-model-workflow\ndescription: "old"\n---\n\n# Body\n',
    'utf8',
  );
  const { server, store, router, updater } = await createSchedulerServer({
    dataDir,
    pluginRoot,
    hostSurface: 'app',
    listPluginsImpl: async () => ({ ok: true, plugins: [] }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'config-lock-test', version: '1.0.0' });
  try {
    const provider = await store.addProvider({ templateId: 'openai', name: 'Lock-Target' });
    await store.addKey(provider.id, { label: 'K1', secret: 'sk-lock-11111111' });
    await store.updateRouting({
      planMode: 'serial',
      plan: [
        {
          id: 'mcp-lock-plan',
          providerId: provider.id,
          model: 'lock-m',
          label: 'Lock Plan',
          enabled: true,
          runner: 'http',
        },
      ],
      implement: [],
    });
    const backup = store.exportSafeConfig(PLUGIN_VERSION);
    let enteredResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    router.runners = {
      http: async ({ signal }) => {
        enteredResolve();
        if (signal.aborted) {
          return {
            ok: false,
            output: '',
            error: 'Task aborted by user.',
            aborted: true,
            durationMs: 1,
            exitCode: null,
            stderr: '',
            stdout: '',
          };
        }
        await new Promise((resolve) =>
          signal.addEventListener('abort', resolve, { once: true }),
        );
        return {
          ok: false,
          output: '',
          error: 'Task aborted by user.',
          aborted: true,
          durationMs: 1,
          exitCode: null,
          stderr: '',
          stdout: '',
        };
      },
    };
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await updater.resolveInstallChannel().catch(() => {});
    updater._channelResolved = true;
    updater.installChannel = { managed: false, resolvedVia: 'default', source: 'local' };

    const started = router.startRun({ stage: 'plan', prompt: 'blocked plan', workspacePath: ws });
    assert.equal(started.ok, true);
    await entered;

    const lockedCalls = [
      ['app_save_routing', { routing: { maxParallel: 3 } }],
      ['app_add_provider', { templateId: 'openai', name: 'Blocked-Provider' }],
      ['app_save_provider', { providerId: provider.id, patch: { name: 'Blocked-Rename' } }],
      ['app_delete_provider', { providerId: provider.id }],
      [
        'app_manage_keys',
        {
          providerId: provider.id,
          action: 'add',
          label: 'Blocked',
          secret: 'sk-blocked-22222222',
        },
      ],
      ['app_save_balance_auth', { providerId: provider.id, consoleUrl: 'https://www.packyapi.ai', balanceUserId: '123', systemAccessToken: 'sys-blocked-token' }],
      ['app_import_config', { jsonText: JSON.stringify(backup) }],
      ['app_cli_set_path', { cliId: 'codex', path: '/usr/local/bin/codex' }],
      ['app_cli_uninstall', { cliId: 'codex' }],
      ['app_apply_update', {}],
    ];
    for (const [name, args] of lockedCalls) {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(res.isError, true, `${name} must be locked while a run is active`);
      assert.equal(
        res.structuredContent?.code,
        'CONFIG_LOCKED_WHILE_RUNNING',
        `${name} lock code`,
      );
      assert.ok((res.structuredContent?.activeRunCount ?? 0) >= 1, `${name} activeRunCount`);
      assert.ok(Array.isArray(res.structuredContent?.activeRuns), `${name} activeRuns`);
      assert.equal(
        res.content?.[0]?.text,
        '当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务',
      );
    }
    assert.equal(store.config.providers[provider.id]?.name, 'Lock-Target');
    assert.equal(
      Object.values(store.config.providers).some((p) => p?.name === 'Blocked-Provider'),
      false,
    );

    const exportRes = await client.callTool({ name: 'app_export_config', arguments: {} });
    assert.notEqual(exportRes.isError, true);
    assert.equal(exportRes.structuredContent?.backup?.format, 'model-scheduler-backup');
    const runsRes = await client.callTool({ name: 'app_get_runs', arguments: {} });
    assert.notEqual(runsRes.isError, true);
    assert.ok((runsRes.structuredContent?.activeRuns?.length ?? 0) >= 1);

    const cancelRes = await client.callTool({
      name: 'app_cancel_run',
      arguments: { runId: started.runId },
    });
    assert.notEqual(cancelRes.isError, true);
    assert.equal(cancelRes.structuredContent?.cancelled, true);
    const waited = await router.waitForRun(started.runId, { waitMs: 2000 });
    assert.equal(waited.result.status, 'aborted');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && router.getActiveRunsSummary().length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(router.getActiveRunsSummary().length, 0);

    const saveRoutingRes = await client.callTool({
      name: 'app_save_routing',
      arguments: { routing: { maxParallel: 3 } },
    });
    assert.notEqual(saveRoutingRes.isError, true);
    const addProviderRes = await client.callTool({
      name: 'app_add_provider',
      arguments: { templateId: 'openai', name: 'After-Cancel' },
    });
    assert.notEqual(addProviderRes.isError, true);
    const tempProviderId = addProviderRes.structuredContent?.provider?.id;
    assert.ok(tempProviderId, 'app_add_provider succeeds after cancellation');
    const saveProviderRes = await client.callTool({
      name: 'app_save_provider',
      arguments: { providerId: provider.id, patch: { name: 'After-Cancel-Target' } },
    });
    assert.notEqual(saveProviderRes.isError, true);
    const deleteProviderRes = await client.callTool({
      name: 'app_delete_provider',
      arguments: { providerId: tempProviderId },
    });
    assert.notEqual(deleteProviderRes.isError, true);
    const manageKeysRes = await client.callTool({
      name: 'app_manage_keys',
      arguments: {
        providerId: provider.id,
        action: 'add',
        label: 'After',
        secret: 'sk-after-cancel-33333333',
      },
    });
    assert.notEqual(manageKeysRes.isError, true);
    const importRes = await client.callTool({
      name: 'app_import_config',
      arguments: { jsonText: JSON.stringify(backup) },
    });
    assert.notEqual(importRes.isError, true);
    assert.equal(importRes.structuredContent?.ok, true);
  } finally {
    router.cancelActiveRun();
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await store.flushWrites().catch(() => {});
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('MCP app_get_state auto-detects and live-syncs client locale changes, falling back to English when unsupported', async () => {
  const runScenario = async ({ clientLocale, clientLocaleSource = 'host', expectedLang, expectedSource }) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ms-mcp-locale-'));
    const { server, store } = await createSchedulerServer({ dataDir });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-locale-client', version: '0.1.0' });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const first = await client.callTool({
        name: 'app_get_state',
        arguments: { refreshClis: false, clientLocale, clientLocaleSource },
      });
      assert.notEqual(first.isError, true);
      assert.equal(first.structuredContent?.config?.uiLanguage, expectedLang);
      assert.equal(first.structuredContent?.config?.uiLanguageSource, expectedSource);
      assert.equal(first.structuredContent?.config?.lastClientLocale, clientLocale.toLowerCase());

      // Live client locale changes update immediately (supported -> target, unsupported -> 'en')
      if (expectedSource === 'auto') {
        const second = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'ru-RU', clientLocaleSource: 'host' },
        });
        assert.equal(second.structuredContent?.config?.uiLanguage, 'ru');
        assert.equal(second.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(second.structuredContent?.config?.lastClientLocale, 'ru-ru');

        const third = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'fr-FR', clientLocaleSource: 'host' },
        });
        assert.equal(third.structuredContent?.config?.uiLanguage, 'en');
        assert.equal(third.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(third.structuredContent?.config?.lastClientLocale, 'fr-fr');
      }

      // Manual app_set_language stays preserved while client locale is unchanged
      const manual = await client.callTool({
        name: 'app_set_language',
        arguments: { language: 'ko' },
      });
      assert.notEqual(manual.isError, true);
      assert.equal(manual.structuredContent?.config?.uiLanguage, 'ko');
      assert.equal(manual.structuredContent?.config?.uiLanguageSource, 'user');

      if (expectedSource === 'auto') {
        const sameHost = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'fr-FR', clientLocaleSource: 'host' },
        });
        assert.equal(sameHost.structuredContent?.config?.uiLanguage, 'ko');
        assert.equal(sameHost.structuredContent?.config?.uiLanguageSource, 'user');

        const changedHost = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'ru-RU', clientLocaleSource: 'host' },
        });
        assert.equal(changedHost.structuredContent?.config?.uiLanguage, 'ru');
        assert.equal(changedHost.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(changedHost.structuredContent?.config?.lastClientLocale, 'ru-ru');

        const changedUnsupported = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'de-DE', clientLocaleSource: 'host' },
        });
        assert.equal(changedUnsupported.structuredContent?.config?.uiLanguage, 'en');
        assert.equal(changedUnsupported.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(changedUnsupported.structuredContent?.config?.lastClientLocale, 'de-de');

        // Exporting excludes language fields, and importing a backup with a different legacy language keeps local client-language state
        const exportedRes = await client.callTool({ name: 'app_export_config', arguments: {} });
        assert.notEqual(exportedRes.isError, true);
        const exportedBackup = exportedRes.structuredContent?.backup;
        assert.equal('uiLanguage' in exportedBackup.config, false);
        assert.equal('uiLanguageSource' in exportedBackup.config, false);
        assert.equal('lastClientLocale' in exportedBackup.config, false);
        exportedBackup.config.uiLanguage = 'la';
        const importedRes = await client.callTool({
          name: 'app_import_config',
          arguments: { jsonText: JSON.stringify(exportedBackup) },
        });
        assert.notEqual(importedRes.isError, true);
        assert.equal(importedRes.structuredContent?.config?.uiLanguage, 'en');
        assert.equal(importedRes.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(importedRes.structuredContent?.config?.lastClientLocale, 'de-de');

        const afterImportSync = await client.callTool({
          name: 'app_get_state',
          arguments: { refreshClis: false, clientLocale: 'ja-JP', clientLocaleSource: 'host' },
        });
        assert.equal(afterImportSync.structuredContent?.config?.uiLanguage, 'ja');
        assert.equal(afterImportSync.structuredContent?.config?.uiLanguageSource, 'auto');
        assert.equal(afterImportSync.structuredContent?.config?.lastClientLocale, 'ja-jp');
      }
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await store.flushWrites().catch(() => {});
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };

  await runScenario({ clientLocale: 'ja-JP', expectedLang: 'ja', expectedSource: 'auto' });
  await runScenario({ clientLocale: 'zh-CN', expectedLang: 'zh', expectedSource: 'auto' });
  await runScenario({ clientLocale: 'fr-FR', expectedLang: 'en', expectedSource: 'auto' });
  await runScenario({
    clientLocale: 'zh-TW',
    clientLocaleSource: 'browser',
    expectedLang: 'zh',
    expectedSource: 'auto_browser',
  });
});
