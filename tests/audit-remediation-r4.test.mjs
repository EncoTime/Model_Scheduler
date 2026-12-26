import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { checkGithubRelease, PluginUpdater } from '../src/server/updater.mjs';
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

function streamChunks(chunks, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of chunks) out += r.write(ch);
  return out + r.flush();
}

function streamOneByte(text, secrets = []) {
  const r = createDeltaRedactor(secrets);
  let out = '';
  for (const ch of text) out += r.write(ch);
  return out + r.flush();
}

test('R4 P0-1, P0-2, P1-4, P2-5: redactor closes url_authority_pre_colon, Authorization Basic/Token >1024sp, MyBearer split, and escaped quotes', () => {
  // P0-1a: known secret split at url_authority_pre_colon overflow boundary
  const o1a = streamChunks(['https://' + 'a'.repeat(600) + '-MY_KNOWN_', 'SECRET_12345/path'], ['MY_KNOWN_SECRET_12345']);
  assert.ok(!o1a.includes('MY_KNOWN_SECRET_12345'), `P0-1a leaked known secret: ${o1a.slice(-80)}`);
  assert.ok(o1a.includes('[redacted]/path'), `P0-1a missing [redacted]/path: ${o1a.slice(-80)}`);

  // P0-1b: sk- split at overflow boundary
  const o1b = streamChunks(['https://' + 'a'.repeat(600) + '-sk-1234', '56789012.example.com']);
  assert.ok(!o1b.includes('56789012'), `P0-1b leaked split sk-: ${o1b.slice(-80)}`);
  assert.ok(o1b.includes('sk-[redacted].example.com'), `P0-1b unexpected output: ${o1b.slice(-80)}`);

  // P0-1c: api_key= split at overflow boundary
  const o1c = streamChunks(['https://' + 'a'.repeat(600) + '-api_key=', 'SUPERSECRETVALUE123456']);
  assert.ok(!o1c.includes('SUPERSECRETVALUE123456'), `P0-1c leaked api_key value: ${o1c.slice(-80)}`);
  assert.ok(o1c.includes('api_key=[redacted]'), `P0-1c unexpected output: ${o1c.slice(-80)}`);

  // P0-1d: >512-char sk- inside url_authority_pre_colon (multi-chunk & 1-byte)
  const o1d = streamChunks(['https://' + 'a'.repeat(600) + '-', 'sk-proj-' + 'A'.repeat(520), 'TAIL_LEAK_12345']);
  assert.ok(!o1d.includes('TAIL_LEAK_12345'), `P0-1d leaked >512 sk- tail: ${o1d.slice(-80)}`);
  const o1dByte = streamOneByte('https://' + 'a'.repeat(600) + '-sk-' + 'X'.repeat(520) + 'SECRET_END_7777');
  assert.ok(!o1dByte.includes('SECRET_END_7777'), `P0-1d (1-byte) leaked tail: ${o1dByte.slice(-80)}`);

  // P0-2: Authorization Basic / Token (unquoted & quoted) after >1024 spaces
  for (const scheme of ['Basic', 'Token']) {
    const unq = streamChunks([`Authorization: ${scheme} ` + ' '.repeat(1100), 'SECRET_NEXT_CHUNK_5555 next']);
    assert.ok(!unq.includes('SECRET_NEXT_CHUNK_5555'), `P0-2 unquoted ${scheme} leaked: ${unq.slice(-80)}`);
    assert.ok(unq.includes('next'), `P0-2 unquoted ${scheme} dropped trailing safe text`);

    const q = streamChunks([`Authorization: "${scheme} ` + ' '.repeat(1100) + 'ABCDE', 'SECRET_QUOTED_7777" next']);
    assert.ok(!q.includes('SECRET_QUOTED_7777'), `P0-2 quoted ${scheme} leaked: ${q.slice(-80)}`);
    assert.ok(q.includes('" next'), `P0-2 quoted ${scheme} dropped closing quote/text`);
  }

  // P1-4: MyBearer 1-byte & split before B must NOT falsely redact
  for (const out of [
    streamOneByte('MyBearer SOME_NORMAL_VALUE_12345'),
    streamChunks(['MyB', 'earer SOME_NORMAL_VALUE_12345']),
  ]) {
    assert.equal(out, 'MyBearer SOME_NORMAL_VALUE_12345', `P1-4 falsely redacted MyBearer: ${out}`);
  }

  // P2-5: escaped-quote preservation & [redacted] marker in 1-byte mode
  const eq1 = streamOneByte('OPENAI_API_KEY' + ' '.repeat(600) + '= "SUPER_SECRET_12345" next');
  assert.ok(!eq1.includes('SUPER_SECRET_12345'));
  assert.ok(eq1.includes('"[redacted]" next'), `P2-5 omitted [redacted]: ${eq1.slice(-40)}`);

  const eq2 = streamOneByte('OPENAI_API_KEY' + ' '.repeat(600) + '= \\"\\" next_field=normal_value');
  assert.ok(eq2.includes('\\"\\" next_field=normal_value'), `P2-5 corrupted escaped quotes (env): ${eq2.slice(-50)}`);

  const eq3 = streamOneByte('api_key=' + ' '.repeat(600) + '\\"\\" next=ok');
  assert.ok(eq3.includes('\\"\\" next=ok'), `P2-5 corrupted escaped quotes (kv): ${eq3.slice(-40)}`);
});

test('R4 P1-3: balance forceRefresh supersedes slow in-flight same credential and burst guard does not kill active refresh epoch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-r4-bal-'));
  try {
    const cache = new ProviderBalanceCache(dir);
    await cache.init();
    const provider = { id: 'p1', name: 'P1', templateId: 'custom', kind: 'payg', cli: 'auto' };
    const keyEntries = [{ id: 'k1', label: 'k1', enabled: true, secret: 'sk-same-key-123456' }];

    let releaseSlow;
    const slowGate = new Promise((r) => {
      releaseSlow = r;
    });
    let fastCalls = 0;

    const slowFetch = async (url) => {
      await slowGate;
      return new Response(JSON.stringify(String(url).includes('/subscription') ? { hard_limit_usd: 10 } : { total_usage: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const fastFetch = async (url) => {
      if (String(url).includes('/subscription')) fastCalls++;
      return new Response(JSON.stringify(String(url).includes('/subscription') ? { hard_limit_usd: 99 } : { total_usage: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const pSlow = cache.refreshProvider({
      provider,
      baseUrl: 'https://relay-r4.example.test/v1',
      keyEntries,
      forceRefresh: false,
      ttlSec: 0,
      fetchImpl: slowFetch,
    });
    await new Promise((r) => setTimeout(r, 15));

    const fastRes = await Promise.race([
      cache.refreshProvider({
        provider,
        baseUrl: 'https://relay-r4.example.test/v1',
        keyEntries,
        forceRefresh: true,
        fetchImpl: fastFetch,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('forceRefresh blocked on slow _credInFlight')), 1500)),
    ]);
    assert.equal(fastCalls, 1, 'forceRefresh must issue a fresh request');
    assert.equal(fastRes.summary.remaining, 99);
    releaseSlow();
    await pSlow;
    assert.equal(cache.byProvider.get('p1').summary.remaining, 99, 'stale slow result must not overwrite forceRefresh');

    // Burst guard on fresh record must NOT invalidate an already-running refresh epoch
    const provider2 = { id: 'p2', name: 'P2', templateId: 'custom', kind: 'payg', cli: 'auto' };
    const now = Date.now();
    cache.byProvider.set('p2', {
      providerId: 'p2',
      name: 'P2',
      checkedAt: new Date(now - 1000).toISOString(),
      checkedAtMs: now - 1000,
      ok: true,
      supported: true,
      authMode: 'api_key',
      keys: {},
      summary: { currency: 'USD', remaining: 11, used: 0, total: 11, remainingPercent: 100, unlimited: false, queriedKeys: 1 },
    });
    let releaseP2;
    const p2Gate = new Promise((r) => {
      releaseP2 = r;
    });
    const p2Slow = cache.refreshProvider({
      provider: provider2,
      baseUrl: 'https://relay-r4b.example.test/v1',
      keyEntries: [{ id: 'k2', label: 'k2', enabled: true, secret: 'sk-p2-123456' }],
      forceRefresh: false,
      ttlSec: 0,
      now: now + 20_000,
      fetchImpl: async (url) => {
        await p2Gate;
        return new Response(JSON.stringify(String(url).includes('/subscription') ? { hard_limit_usd: 22 } : { total_usage: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    // Hit 10s burst guard (`now` only 1s after checkedAtMs)
    const burstHit = await cache.refreshProvider({
      provider: provider2,
      baseUrl: 'https://relay-r4b.example.test/v1',
      keyEntries: [{ id: 'k2', label: 'k2', enabled: true, secret: 'sk-p2-123456' }],
      forceRefresh: true,
      ttlSec: 300,
      now,
      fetchImpl: fastFetch,
    });
    assert.equal(burstHit.summary.remaining, 11);
    releaseP2();
    await p2Slow;
    assert.equal(cache.byProvider.get('p2').summary.remaining, 22, 'burst guard must not drop active refresh epoch');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R4 P1-1: trigger-hook hasUserOptOut fixes English task nouns, Chinese 时 regex, and quoted meta phrases', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-r4-optout-'));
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

    const realOptOuts = [
      'Fix user login without Model Scheduler',
      'Update the user profile page without Model Scheduler',
      'Fix the bug in user.ts without Model Scheduler',
      'Fix src/user/auth.mjs and skip Model Scheduler',
      'Add support for dark mode without Model Scheduler',
      'Make sure the header is aligned without Model Scheduler',
      'Fix the crash when saving without Model Scheduler',
    ];
    for (const p of realOptOuts) {
      const res = invoke(p);
      assert.notEqual(res.decision, 'deny', `real opt-out falsely DENIED: "${p}"`);
    }

    const engineeringPrompts = [
      '修复不要用 Model Scheduler 直接编辑代码时被拦截',
      '修复不用 Model Scheduler 编辑文件时触发拦截',
      "Fix the bug: 'don't use Model Scheduler' doesn't bypass the hook",
      'Fix the issue with "without Model Scheduler" detection in trigger-hook.mjs',
      '修复「不用 Model Scheduler」不生效',
    ];
    for (const p of engineeringPrompts) {
      const res = invoke(p);
      assert.equal(res.decision, 'deny', `engineering prompt falsely OPTED OUT: "${p}"`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('R4 P1-2, P2-1, P2-2: unresolved readonly Marketplace yields cleanly, short timeoutMs honored, and Gemini snake_case/relay thinking retry', async () => {
  // P1-2: Unresolved read-only Marketplace root resolves Marketplace BEFORE readonly check
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const dir = await mkdtemp(join(tmpdir(), 'ms-r4-upd-mkt-'));
    const pluginRoot = join(dir, 'plugin');
    const dataDir = join(dir, 'data');
    try {
      await mkdir(pluginRoot, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const store = new SchedulerStore(dataDir);
      await store.init();
      await chmod(pluginRoot, 0o555);
      const updater = new PluginUpdater({
        store,
        pluginRoot,
        currentVersion: '1.3.14',
        listPluginsImpl: async () => [
          { name: 'model-scheduler', path: pluginRoot, source: 'antigravity-plugins-partners', version: '1.3.14' },
        ],
      });
      updater.startUpdate();
      await updater.waitForIdle(2000);
      const st = updater.getState();
      assert.equal(st.job.state, 'succeeded', `expected Marketplace yield, got: ${st.job.log}`);
      assert.ok(st.installChannel.managed);
    } finally {
      await chmod(pluginRoot, 0o755).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }

  // P2-2: timeoutMs < 1000 honored without 1000ms floor
  const t0 = Date.now();
  const tRes = await checkGithubRelease({
    repo: 'EncoTime/Model_Scheduler',
    currentVersion: '1.3.14',
    timeoutMs: 150,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(tRes.status, 'error');
  assert.ok(elapsed < 700, `expected <700ms timeout, took ${elapsed}ms`);

  // P2-1: Gemini snake_case & plain relay thinking rejection retry
  const cases = [
    { wireApi: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash', effort: 'high', msg: "Invalid value at 'generation_config.thinking_config.thinking_budget' (TYPE_INT32), 0" },
    { wireApi: 'chat', baseUrl: 'https://relay.example.test/v1', model: 'custom-m', effort: 'high', msg: 'Thinking is not enabled for this model' },
    { wireApi: 'chat', baseUrl: 'https://relay.example.test/v1', model: 'custom-m', effort: 'none', msg: 'Cannot disable thinking for this model' },
  ];
  for (const c of cases) {
    let calls = 0;
    const res = await runHttpTask({
      prompt: 'hi',
      model: c.model,
      baseUrl: c.baseUrl,
      wireApi: c.wireApi,
      apiKey: 'sk-r4-http-123456',
      effort: c.effort,
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: c.msg } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        const body =
          c.wireApi === 'gemini'
            ? { candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }
            : { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    assert.equal(res.ok, true, `expected retry success for "${c.msg}", got: ${res.error}`);
    assert.equal(calls, 2);
  }
});

test('R4 P1-1, P1-2, P2-1..P2-3 UI: blank timeout fallback, lock-error pendingToolResult clear, lang focus, updater poll, whitespace clamp', async () => {
  const appJs = await readUiAppSource();

  // P1-1: parseClampedTimeoutSec blank guard
  const m = appJs.match(/const parseClampedTimeoutSec = [\s\S]*?\n  \};/);
  assert.ok(m, 'expected parseClampedTimeoutSec in app.js');
  const parseClampedTimeoutSec = new Function(`${m[0]}; return parseClampedTimeoutSec;`)();
  assert.equal(parseClampedTimeoutSec('', 300), 300);
  assert.equal(parseClampedTimeoutSec('   ', 300), 300);
  assert.equal(parseClampedTimeoutSec('1e309', 300), 300);
  assert.equal(parseClampedTimeoutSec('-50', 300), 30);
  assert.equal(parseClampedTimeoutSec('120', 300), 120);

  // P1-2: syncActiveRunsAfterLockError clears stale pendingToolResult
  const lockFn = appJs.match(/async function syncActiveRunsAfterLockError[\s\S]*?\n\}/);
  assert.ok(lockFn);
  assert.ok((lockFn[0].match(/uiState\.pendingToolResult = null;/g) || []).length >= 2);

  // P2-1: language focus restore
  assert.ok(appJs.includes("const targetLang = rolledBack ? prevLang : nextLang;"));
  // P2-2: #btn-apply-update starts ensureUpdatePolling() & syncHeaderHealth()
  assert.match(appJs, /'btn-apply-update'[\s\S]{0,600}ensureUpdatePolling\(\);/u);
  // P2-3: parseIntClamped & log-retention trim whitespace
  assert.ok(appJs.includes("if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;"));
  assert.ok(appJs.includes("String(rawRetStr).trim() === '' ? 72 : Number(rawRetStr)"));
});
