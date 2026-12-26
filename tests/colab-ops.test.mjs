import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  buildColabConnectUrlFromEndpoint,
  createColabRuntime,
  deleteColabFile,
  execColabCode,
  getColabRuntimeUrl,
  getColabWhoami,
  listColabFiles,
  listColabSessions,
  logoutColab,
  parseColabLsOutput,
  parseColabSessionsOutput,
  parseColabWhoamiOutput,
  restartColabKernel,
  stopColabRuntime,
  validateColabRemotePath,
  validateColabSessionName,
  validateColabStopTarget,
} from '../src/server/colab-ops.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { readUiAppSource } from './helpers/ui-source.mjs';

test('colab-ops validators enforce safe session names, endpoints, and remote paths', () => {
  assert.equal(validateColabSessionName('gpu-train_1.0').ok, true);
  assert.equal(validateColabSessionName('').ok, false);
  assert.equal(validateColabSessionName('-bad').ok, false);
  assert.equal(validateColabSessionName('bad name').ok, false);

  assert.equal(validateColabStopTarget('gpu-1').ok, true);
  assert.equal(validateColabStopTarget('m-s-abc123:8080').ok, true);
  assert.equal(validateColabStopTarget('--all').ok, false);

  assert.equal(validateColabRemotePath('/content/train.py').ok, true);
  assert.equal(validateColabRemotePath('/content/../etc/passwd').ok, false);
  assert.equal(validateColabRemotePath('-rf').ok, false);
  assert.equal(validateColabRemotePath('/content', { forDelete: true }).ok, false);
  assert.equal(validateColabRemotePath('/content/', { forDelete: true }).ok, false);
  assert.equal(validateColabRemotePath('content', { forDelete: true }).ok, false);
  assert.equal(validateColabRemotePath('/', { forDelete: true }).ok, false);
  assert.equal(validateColabRemotePath('/content/tmp.bin', { forDelete: true }).ok, true);
});

test('colab-ops parsers handle sessions (named, orphan, empty), whoami, and ls', () => {
  const empty = parseColabSessionsOutput('[colab] No active sessions found on server.\n');
  assert.equal(empty.sessions.length, 0);
  assert.equal(empty.matchedEmpty, true);

  const parsed = parseColabSessionsOutput(
    [
      '[trainer] m-s-abc123 | Hardware: A100 | Shape: High-RAM | Variant: GPU | Status: IDLE',
      '[?] m-s-orphan9 | Hardware: T4 | Shape: Standard | Variant: GPU',
      '',
    ].join('\n'),
  );
  assert.equal(parsed.sessions.length, 2);
  assert.deepEqual(parsed.sessions[0], {
    name: 'trainer',
    endpoint: 'm-s-abc123',
    hardware: 'A100',
    shape: 'High-RAM',
    variant: 'GPU',
    status: 'IDLE',
    isOrphan: false,
  });
  assert.equal(parsed.sessions[1].isOrphan, true);
  assert.equal(parsed.sessions[1].endpoint, 'm-s-orphan9');

  const who = parseColabWhoamiOutput('Provider: oauth2\nEmail: user@example.com\nToken: super-secret\n');
  assert.deepEqual(who, { ok: true, email: 'user@example.com', provider: 'oauth2' });
  assert.equal(JSON.stringify(who).includes('super-secret'), false);

  const whoReal = parseColabWhoamiOutput('Auth provider: oauth2\nEmail: user@example.com\n');
  assert.deepEqual(whoReal, { ok: true, email: 'user@example.com', provider: 'oauth2' });

  const ls = parseColabLsOutput('[colab] Notice\ncheckpoints/\ntrain.py\n', '/content');
  assert.deepEqual(ls, [
    { name: 'checkpoints', isDir: true, path: '/content/checkpoints' },
    { name: 'train.py', isDir: false, path: '/content/train.py' },
  ]);

  const url = buildColabConnectUrlFromEndpoint('m-s-orphan9');
  assert.equal(
    url,
    'https://colab.research.google.com/notebooks/empty.ipynb?dbu=%2Ftun%2Fm%2Fm-s-orphan9#datalabBackendUrl=https://colab.research.google.com/tun/m/m-s-orphan9',
  );
});

test('colab-ops commands pass --auth adc before subcommand, gate --high-mem, support exec abort, and manage files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-ops-mock-'));
  try {
    const scriptPath = join(dir, 'colab-ops-mock.mjs');
    await writeFile(
      scriptPath,
      [
        'const args = process.argv.slice(2);',
        'const isAdc = args[0] === "--auth" && args[1] === "adc";',
        'const sub = isAdc ? args.slice(2) : args;',
        'const cmd = sub[0];',
        'if (cmd === "sessions") {',
        '  console.log("[s1] m-s-1 | Hardware: T4 | Shape: Standard | Variant: GPU");',
        '  process.exit(0);',
        '}',
        'if (cmd === "whoami") {',
        '  console.log("Provider: " + (isAdc ? "adc" : "oauth2"));',
        '  console.log("Email: dev@example.com");',
        '  process.exit(0);',
        '}',
        'if (cmd === "new") {',
        '  console.log(JSON.stringify({ isAdc, sub }));',
        '  process.exit(0);',
        '}',
        'if (cmd === "stop" || cmd === "restart-kernel" || cmd === "logout" || cmd === "rm") {',
        '  console.log("OK " + JSON.stringify({ isAdc, sub }));',
        '  process.exit(0);',
        '}',
        'if (cmd === "url") {',
        '  console.log("https://colab.research.google.com/notebooks/empty.ipynb?dbu=%2Ftun%2Fm%2Fm-s-1#datalabBackendUrl=https://colab.research.google.com/tun/m/m-s-1");',
        '  process.exit(0);',
        '}',
        'if (cmd === "ls") {',
        '  console.log("data/");',
        '  console.log("run.py");',
        '  process.exit(0);',
        '}',
        'if (cmd === "exec") {',
        '  let buf = "";',
        '  process.stdin.on("data", (c) => { buf += c.toString("utf8"); });',
        '  process.stdin.on("end", () => {',
        '    if (buf.includes("SLEEP")) {',
        '      setTimeout(() => { console.log("done"); process.exit(0); }, 10000);',
        '      return;',
        '    }',
        '    console.log("RAN:" + buf.trim());',
        '    process.exit(0);',
        '  });',
        '} else {',
        '  process.exit(2);',
        '}',
      ].join('\n'),
      'utf8',
    );
    await chmod(scriptPath, 0o755);
    const mgr = { resolveExecutable: async () => ({ executable: scriptPath }) };

    const sRes = await listColabSessions(mgr, { authMode: 'adc' });
    assert.equal(sRes.ok, true);
    assert.equal(sRes.sessions[0].name, 's1');

    const wRes = await getColabWhoami(mgr, { authMode: 'adc' });
    assert.deepEqual(wRes, { ok: true, email: 'dev@example.com', provider: 'adc', errorCode: '', error: '' });

    // --high-mem kept for A100, stripped for L4
    const a100 = await createColabRuntime(mgr, { session: 'tr1', accelerator: 'A100', highMem: true, authMode: 'adc' });
    assert.equal(a100.ok, true);
    const a100Data = JSON.parse(a100.message);
    assert.equal(a100Data.isAdc, true);
    assert.deepEqual(a100Data.sub, ['new', '-s', 'tr1', '--gpu', 'A100', '--high-mem']);

    const l4 = await createColabRuntime(mgr, { session: 'tr2', accelerator: 'L4', highMem: true, authMode: 'oauth2' });
    assert.equal(l4.ok, true);
    const l4Data = JSON.parse(l4.message);
    assert.equal(l4Data.isAdc, false);
    assert.deepEqual(l4Data.sub, ['new', '-s', 'tr2', '--gpu', 'L4']);

    assert.equal((await stopColabRuntime(mgr, { target: 'm-s-orphan9' })).ok, true);
    assert.equal((await stopColabRuntime(mgr, { all: true })).ok, true);
    assert.equal((await restartColabKernel(mgr, { session: 's1' })).ok, true);
    assert.equal((await logoutColab(mgr)).ok, true);

    const urlRes = await getColabRuntimeUrl(mgr, { session: 's1' });
    assert.equal(urlRes.ok, true);
    assert.ok(urlRes.url.startsWith('https://colab.research.google.com/'));

    const lsRes = await listColabFiles(mgr, { session: 's1', path: '/content' });
    assert.equal(lsRes.ok, true);
    assert.equal(lsRes.entries.length, 2);

    assert.equal((await deleteColabFile(mgr, { session: 's1', path: '/content' })).ok, false);
    assert.equal((await deleteColabFile(mgr, { session: 's1', path: '/content/run.py' })).ok, true);

    const execOk = await execColabCode(mgr, { session: 's1', code: 'print(42)', timeoutSec: 30 });
    assert.equal(execOk.ok, true);
    assert.equal(execOk.stdout.trim(), 'RAN:print(42)');

    const ac = new AbortController();
    const execPromise = execColabCode(mgr, { session: 's1', code: 'SLEEP', timeoutSec: 30, signal: ac.signal });
    setTimeout(() => ac.abort(), 80);
    const aborted = await execPromise;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.errorCode, 'aborted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conditional Colab tab markup/navigation and app-only tool isolation', async () => {
  const html = await readFile(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  assert.match(
    html,
    /id="tab-clis"[\s\S]*?<\/button>\s*<button[^>]*id="tab-colab"[^>]*data-tab="colab"[^>]*hidden/u,
  );
  const appSrc = await readUiAppSource();
  assert.match(appSrc, /tabButtons\.filter\(\(b\)\s*=>\s*!b\.hidden\)/u);
  assert.ok(appSrc.includes('function syncColabTabVisibility('));
  assert.ok(appSrc.includes("data-goto-tab=\"colab\""));

  const colabTools = [
    'app_colab_overview',
    'app_colab_create_runtime',
    'app_colab_stop_runtime',
    'app_colab_restart_kernel',
    'app_colab_runtime_url',
    'app_colab_logout',
    'app_colab_exec',
    'app_colab_exec_cancel',
    'app_colab_ls',
    'app_colab_rm',
  ];

  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-ops-mcp-'));
  try {
    const appSrv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    const appClient = new Client({ name: 'test-app', version: '1.0.0' });
    await Promise.all([appSrv.server.connect(t1), appClient.connect(t2)]);
    const appNames = (await appClient.listTools()).tools.map((t) => t.name);
    for (const tool of colabTools) {
      assert.ok(appNames.includes(tool), `app surface missing ${tool}`);
    }
    await appClient.close();
    await appSrv.server.close();

    for (const surface of ['cli', 'ide']) {
      const s = await createSchedulerServer({ dataDir: dir, hostSurface: surface });
      const [c1, c2] = InMemoryTransport.createLinkedPair();
      const cl = new Client({ name: `test-${surface}`, version: '1.0.0' });
      await Promise.all([s.server.connect(c1), cl.connect(c2)]);
      const names = (await cl.listTools()).tools.map((t) => t.name);
      for (const tool of colabTools) {
        assert.equal(names.includes(tool), false, `${surface} surface must omit ${tool}`);
      }
      await cl.close();
      await s.server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
