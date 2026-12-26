import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { SchedulerStore } from '../src/server/store.mjs';
import { PluginUpdater } from '../src/server/updater.mjs';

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

test('R5 P0-1 & P0-2: redactor redacts :password@ after >512-char sk- inside URL authority and refreshes lastEmittedChar on early returns', () => {
  // P0-1: URL authority containing >512-char sk- followed by :mySuperSecretPass99@example.com/path
  const cases = [
    ['https://' + 'a'.repeat(20) + '.sk-' + 'x'.repeat(520), ':mySuperSecretPass99@example.com/path'],
    ['https://' + 'a'.repeat(520), '.sk-' + 'x'.repeat(600), ':mySuperSecretPass99@example.com/path'],
    ['https://' + 'a'.repeat(520) + '.sk-' + 'x'.repeat(600), ':mySuperSecretPass99@example.com/path'],
  ];
  for (const chunks of cases) {
    const out = streamChunks(chunks);
    assert.ok(!out.includes('mySuperSecretPass99'), `P0-1 leaked URL password: ${out.slice(-80)}`);
    assert.ok(out.includes(':[redacted]@example.com/path'), `P0-1 missing :[redacted]@example.com/path: ${out.slice(-80)}`);
  }
  const oneByteUrl = streamOneByte('https://' + 'a'.repeat(520) + '.sk-' + 'x'.repeat(600) + ':mySuperSecretPass99@example.com/path');
  assert.ok(!oneByteUrl.includes('mySuperSecretPass99'), `P0-1 (1-byte) leaked URL password: ${oneByteUrl.slice(-80)}`);
  assert.ok(oneByteUrl.includes(':[redacted]@example.com/path'), `P0-1 (1-byte) missing :[redacted]@example.com/path`);

  // P0-2: stale lastEmittedChar after pre_sep_* early return must not skip holding chunk-split secrets
  const oSk = streamChunks(['hello', ' api_key' + ' '.repeat(600), 'sk', '-1234567890abcdef']);
  assert.ok(!oSk.includes('1234567890abcdef'), `P0-2 sk- leaked: ${oSk.slice(-60)}`);
  assert.ok(oSk.includes('sk-[redacted]'));

  const oBearer = streamChunks(['hello', ' api_key' + ' '.repeat(600), ...'Bearer myTopSecretToken12345']);
  assert.ok(!oBearer.includes('myTopSecretToken12345'), `P0-2 Bearer leaked: ${oBearer.slice(-60)}`);
  assert.ok(oBearer.includes('Bearer [redacted]'));

  const oGhp = streamChunks(['hello', ' api_key' + ' '.repeat(600), 'ghp_', '1234567890abcdefghij12345']);
  assert.ok(!oGhp.includes('1234567890abcdefghij12345'), `P0-2 ghp_ leaked: ${oGhp.slice(-60)}`);
  assert.ok(oGhp.includes('ghp_[redacted]'));

  // Regression check: MyBearer 1-byte still preserved
  assert.equal(streamOneByte('MyBearer SOME_NORMAL_VALUE_12345'), 'MyBearer SOME_NORMAL_VALUE_12345');
});

test('R5 P1-3: readonly Marketplace root recovers in startUpdate() after transient check() listPlugins failure', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const dir = await mkdtemp(join(tmpdir(), 'ms-r5-upd-'));
  const pRoot = join(dir, 'plugin');
  const dataDir = join(dir, 'data');
  try {
    await mkdir(pRoot, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await chmod(pRoot, 0o555);
    const store = new SchedulerStore(dataDir);
    await store.init();
    let shouldFail = true;
    const updater = new PluginUpdater({
      store,
      pluginRoot: pRoot,
      currentVersion: '1.3.14',
      listPluginsImpl: async () => {
        if (shouldFail) throw new Error('transient agy error');
        return [{ name: 'model-scheduler', path: pRoot, source: 'antigravity-plugins-partners', version: '1.3.14' }];
      },
    });
    const chk = await updater.check();
    assert.equal(chk.installChannel.mode, 'readonly');
    assert.equal(chk.installChannel.listChecked, false);

    shouldFail = false;
    updater.startUpdate();
    await updater.waitForIdle(2000);
    const st = updater.getState();
    assert.equal(st.installChannel.mode, 'marketplace');
    assert.equal(st.job.state, 'succeeded');
  } finally {
    await chmod(pRoot, 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('R5 P1-4: http-runner retries Gemini snake_case fields in "not a valid" and literal_error/extra_forbidden branches', async () => {
  const payloads = [
    { status: 400, body: { error: { message: 'not a valid field: thinking_level' } } },
    { status: 422, body: { detail: [{ type: 'extra_forbidden', loc: ['body', 'generation_config', 'thinking_config'] }] } },
    { status: 422, body: { detail: [{ type: 'literal_error', loc: ['body', 'generation_config', 'thinking_config', 'thinking_level'] }] } },
  ];
  for (const p of payloads) {
    let calls = 0;
    const res = await runHttpTask({
      prompt: 'hi',
      model: 'gemini-3-pro',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      wireApi: 'gemini',
      apiKey: 'sk-r5-gemini-123456',
      effort: 'high',
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify(p.body), { status: p.status, headers: { 'content-type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] } }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.equal(res.ok, true, `expected retry success for ${JSON.stringify(p.body)}, got: ${res.error}`);
    assert.equal(calls, 2);
  }
});

test('R5 P1-5: trigger-hook hasUserOptOut blocks quoted verify/check/why and intervening users verb phrases', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-r5-optout-'));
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

    for (const p of [
      'Verify that "skip model scheduler" works properly',
      'Check why "don\'t use model scheduler" is not matching',
      'Users complain they cannot edit files without model scheduler',
    ]) {
      const res = invoke(p);
      assert.equal(res.decision, 'deny', `engineering prompt falsely opted out: "${p}"`);
    }

    assert.notEqual(invoke('Fix user login without Model Scheduler').decision, 'deny');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
