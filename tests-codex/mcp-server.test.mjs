import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = join(repoRoot, 'dist', 'codex', 'server', 'index.mjs');
const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cx-mcp-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Codex bundled stdio MCP server', () => {
  it('completes initialize, exposes ONLY 5 non-admin tools, and launches console on demand', async () => {
    const dataDir = await makeTempDir();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        PLUGIN_ROOT: join(repoRoot, 'dist', 'codex'),
        PLUGIN_DATA: dataDir,
        MODEL_SCHEDULER_DEPTH: '0',
      },
    });
    const client = new Client({ name: 'codex-smoke-test', version: '1.0.0' }, {});
    try {
      await client.connect(transport);
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'get_routing_summary',
        'open_scheduler_console',
        'poll_scheduler_run',
        'run_code_implement',
        'run_detail_plan',
      ]);
      assert.ok(names.every((n) => !n.startsWith('app_')));

      const summary = await client.callTool({ name: 'get_routing_summary', arguments: {} });
      assert.ok(!summary.isError);
      assert.ok(summary.content[0].text.includes('Codex'));

      const consoleRes = await client.callTool({
        name: 'open_scheduler_console',
        arguments: { openBrowser: false },
      });
      assert.ok(!consoleRes.isError);
      assert.match(consoleRes.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/u);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  });
});
