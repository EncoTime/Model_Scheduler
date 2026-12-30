import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  ColabOverviewCache,
  buildColabConnectUrlFromEndpoint,
  createColabRuntime,
  deleteColabFile,
  enrichColabSessionsWithTelemetry,
  execColabCode,
  getColabRuntimeUrl,
  getColabWhoami,
  listColabFiles,
  listColabSessions,
  logoutColab,
  parseColabLsOutput,
  parseColabSessionCreatedOutput,
  parseColabSessionsOutput,
  parseColabWhoamiOutput,
  restartColabKernel,
  stopColabRuntime,
  validateColabRemotePath,
  validateColabSessionName,
  validateColabStopTarget,
} from '#core/colab-ops.mjs';
import { createSchedulerServer } from '#agy/index.mjs';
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

test('parseColabSessionCreatedOutput parses UTC timestamps, selects latest event, and rejects stale/invalid output', () => {
  const now = Date.parse('2026-12-28T10:30:00Z');
  const parsed = parseColabSessionCreatedOutput(
    [
      '[2026-12-27 08:00:00] EVENT: session_created',
      '[2026-12-28 09:41:29] EVENT: session_created',
      '',
    ].join('\n'),
    { now },
  );
  assert.deepEqual(parsed, { ok: true, startedAtMs: Date.parse('2026-12-28T09:41:29Z') });

  // Older than 48h rejected
  assert.deepEqual(
    parseColabSessionCreatedOutput('[2026-12-25 01:00:00] EVENT: session_created\n', { now }),
    { ok: false, startedAtMs: null },
  );
  // Missing / invalid output rejected
  assert.deepEqual(parseColabSessionCreatedOutput('no events here', { now }), { ok: false, startedAtMs: null });
  assert.deepEqual(parseColabSessionCreatedOutput('', { now }), { ok: false, startedAtMs: null });
});

test('enrichColabSessionsWithTelemetry handles single-instance, zero rate, multi-instance shared rate, and missing quota', () => {
  const startMs = Date.parse('2026-12-28T10:00:00Z');
  const now = Date.parse('2026-12-28T10:30:00Z'); // 0.5 hr
  const one = [{ name: 's1', endpoint: 'ep-1', hardware: 'T4', shape: 'High-RAM', variant: 'GPU', isOrphan: false }];

  // Single instance with cli_log start time and live rate 2.17/hr => 1.09 CU
  const singleEst = enrichColabSessionsWithTelemetry(one, {
    colabQuota: { ok: true, rateHourly: 2.17 },
    sessionMeta: { 'ep-1': { startedAtMs: startMs, startedAtSource: 'cli_log' } },
    now,
  });
  assert.equal(singleEst[0].uptimeSec, 1800);
  assert.equal(singleEst[0].startedAtSource, 'cli_log');
  assert.equal(singleEst[0].consumedCuMode, 'estimated');
  assert.equal(singleEst[0].consumedCu, 1.09);

  // Single instance observed start time
  const singleObs = enrichColabSessionsWithTelemetry(one, {
    colabQuota: { ok: true, rateHourly: 2.0 },
    sessionMeta: { 'ep-1': { startedAtMs: startMs, startedAtSource: 'observed' } },
    now,
  });
  assert.equal(singleObs[0].consumedCuMode, 'observed');
  assert.equal(singleObs[0].consumedCu, 1.0);

  // Zero rate => exact_zero
  const zero = enrichColabSessionsWithTelemetry(one, {
    colabQuota: { ok: true, rateHourly: 0 },
    sessionMeta: { 'ep-1': { startedAtMs: startMs, startedAtSource: 'cli_log' } },
    now,
  });
  assert.equal(zero[0].consumedCuMode, 'exact_zero');
  assert.equal(zero[0].consumedCu, 0);

  // Multiple active instances => multi_instance_shared (do not fabricate split)
  const two = [
    ...one,
    { name: 's2', endpoint: 'ep-2', hardware: 'L4', shape: 'Standard', variant: 'GPU', isOrphan: false },
  ];
  const shared = enrichColabSessionsWithTelemetry(two, {
    colabQuota: { ok: true, rateHourly: 6.5 },
    sessionMeta: { 'ep-1': { startedAtMs: startMs, startedAtSource: 'cli_log' } },
    now,
  });
  assert.equal(shared[0].consumedCuMode, 'multi_instance_shared');
  assert.equal(shared[0].consumedCu, null);
  assert.equal(shared[0].sharedRateHourly, 6.5);
  assert.equal(shared[1].consumedCuMode, 'multi_instance_shared');
  assert.equal(shared[1].startedAtSource, 'observed');

  // Missing quota => unavailable
  const noQuota = enrichColabSessionsWithTelemetry(one, { colabQuota: null, sessionMeta: {}, now });
  assert.equal(noQuota[0].consumedCuMode, 'unavailable');
  assert.equal(noQuota[0].consumedCu, null);
});

test('ColabOverviewCache enforces TTL, burst guard, whoami caching, 1x session_created lookup, negative cache, and clearAll', async () => {
  let sessionsCalls = 0;
  let whoamiCalls = 0;
  let logCalls = 0;
  let logResult = { ok: true, startedAtMs: Date.parse('2026-12-28T09:30:00Z') };
  const persisted = [];

  const cache = new ColabOverviewCache({
    listSessions: async () => {
      sessionsCalls++;
      return {
        ok: true,
        sessions: [{ name: 'img-draft', endpoint: 'ep-draft', hardware: 'T4', shape: 'High-RAM', variant: 'GPU', isOrphan: false }],
      };
    },
    getWhoami: async () => {
      whoamiCalls++;
      return { ok: true, email: 'user@example.com', provider: 'oauth2' };
    },
    getSessionCreatedAt: async () => {
      logCalls++;
      return logResult;
    },
    onUpdate: (snap) => persisted.push(snap),
  });

  const t0 = Date.parse('2026-12-28T10:00:00Z');
  const first = await cache.getOverview({ now: t0, colabQuota: { ok: true, rateHourly: 2 } });
  assert.equal(first.sessionsOk, true);
  assert.equal(first.sessions[0].startedAtSource, 'cli_log');
  assert.equal(first.sessions[0].uptimeSec, 1800);
  assert.equal(first.sessions[0].consumedCu, 1.0);
  assert.equal(sessionsCalls, 1);
  assert.equal(whoamiCalls, 1);
  assert.equal(logCalls, 1);

  // Within 30s TTL: zero CLI calls
  const hit = await cache.getOverview({ now: t0 + 15_000, colabQuota: { ok: true, rateHourly: 2 } });
  assert.equal(hit.sessionsFromCache, true);
  assert.equal(hit.whoamiFromCache, true);
  assert.equal(sessionsCalls, 1);
  assert.equal(whoamiCalls, 1);
  assert.equal(logCalls, 1);

  // forceRefresh within 10s burst guard: still cached
  await cache.getOverview({ forceRefresh: true, now: t0 + 5_000, colabQuota: { ok: true, rateHourly: 2 } });
  assert.equal(sessionsCalls, 1);

  // forceRefresh after 10s burst guard (or bypassBurstGuard): refreshes sessions, keeps whoami & cli_log meta cached
  await cache.getOverview({ forceRefresh: true, now: t0 + 12_000, colabQuota: { ok: true, rateHourly: 2 } });
  assert.equal(sessionsCalls, 2);
  assert.equal(whoamiCalls, 1);
  assert.equal(logCalls, 1);

  // Hydrated snapshot from persisted payload preserves cli_log start time with zero calls
  const lastSnap = persisted[persisted.length - 1];
  assert.ok(lastSnap && typeof lastSnap === 'object');
  const hydrated = new ColabOverviewCache({
    listSessions: async () => {
      sessionsCalls++;
      return { ok: true, sessions: lastSnap.sessions };
    },
    getWhoami: async () => {
      whoamiCalls++;
      return lastSnap.whoami;
    },
    getSessionCreatedAt: async () => {
      logCalls++;
      return { ok: false, startedAtMs: null };
    },
    initialSnapshot: lastSnap,
    now: t0 + 20_000,
  });
  const disp = hydrated.getDisplaySnapshot({ colabQuota: { ok: true, rateHourly: 2 }, now: t0 + 60_000 });
  assert.equal(disp.ok, true);
  assert.equal(disp.sessions[0].startedAtSource, 'cli_log');
  assert.equal(disp.sessions[0].uptimeSec, 1860);
  assert.equal(logCalls, 1);

  // Stale snapshot (> 48h old) drops both stale sessions and sessionMeta cleanly
  const staleHydrated = new ColabOverviewCache({
    listSessions: async () => ({ ok: true, sessions: [] }),
    getWhoami: async () => ({ ok: false }),
    getSessionCreatedAt: async () => ({ ok: false, startedAtMs: null }),
    initialSnapshot: lastSnap,
    now: t0 + 49 * 3_600_000,
  });
  const staleDisp = staleHydrated.getDisplaySnapshot({ colabQuota: { ok: true, rateHourly: 2 }, now: t0 + 49 * 3_600_000 });
  assert.equal(staleDisp.ok, false);
  assert.equal(staleDisp.sessions.length, 0);

  // Negative caching on missing session_created event
  logResult = { ok: false, startedAtMs: null };
  let negLogCalls = 0;
  const negCache = new ColabOverviewCache({
    listSessions: async () => ({
      ok: true,
      sessions: [{ name: 'ext', endpoint: 'ep-ext', hardware: 'L4', shape: 'Standard', variant: 'GPU', isOrphan: false }],
    }),
    getWhoami: async () => ({ ok: true, email: 'user@example.com', provider: 'oauth2' }),
    getSessionCreatedAt: async () => {
      negLogCalls++;
      return { ok: false, startedAtMs: null };
    },
  });
  await negCache.getOverview({ now: t0 });
  assert.equal(negLogCalls, 1);
  negCache.invalidateSessions();
  await negCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, now: t0 + 20_000 });
  assert.equal(negLogCalls, 1); // negative cached within 60s
  negCache.invalidateSessions();
  await negCache.getOverview({ forceRefresh: true, bypassBurstGuard: true, now: t0 + 65_000 });
  assert.equal(negLogCalls, 2); // retried after 60s

  // clearAll wipes cache and notifies null
  cache.clearAll();
  assert.equal(persisted[persisted.length - 1], null);
  assert.equal(cache.getDisplaySnapshot().sessions.length, 0);
});

test('conditional Colab tab markup/navigation and app-only tool isolation', async () => {
  const html = await readFile(new URL('../adapters/agy/src/ui/index.html', import.meta.url), 'utf8');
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
