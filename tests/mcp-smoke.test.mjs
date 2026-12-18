import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
  } finally {
    await client.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
