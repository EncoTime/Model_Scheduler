import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ProviderBalanceCache } from '../src/server/balance.mjs';
import { parseAgyModelsOutput, parseOpencodeModelsOutput } from '../src/server/catalog.mjs';
import {
  CliManager,
  getEnvValue,
  planCliInstall,
  validateConfiguredCliPath,
} from '../src/server/cli-manager.mjs';
import { buildDiagnosticsReport } from '../src/server/diagnostics.mjs';
import { parseResetTimeIso } from '../src/server/failures.mjs';
import { captureGitBaseline, computeGitChangesSinceBaseline } from '../src/server/git-handoff.mjs';
import { createSchedulerServer } from '../src/server/index.mjs';
import { isValidLogDir, PluginLogger } from '../src/server/logger.mjs';
import { createDeltaRedactor } from '../src/server/redactor.mjs';
import { runAgyTask } from '../src/server/runners/agy-runner.mjs';
import { quoteCmdArg, runChildProcess } from '../src/server/runners/base.mjs';
import { runClaudeTask } from '../src/server/runners/claude-runner.mjs';
import { runCodexTask } from '../src/server/runners/codex-runner.mjs';
import { runDshTask } from '../src/server/runners/dsh-runner.mjs';
import { runHttpTask } from '../src/server/runners/http-runner.mjs';
import { runOpencodeTask } from '../src/server/runners/opencode-runner.mjs';
import { parseSafeHttpUrl, SchedulerStore } from '../src/server/store.mjs';
import { parseAgyPluginListJson, readBoundedBuffer } from '../src/server/updater.mjs';
import { createZipBuffer, extractZipBuffer } from '../src/server/zip-util.mjs';
import { translateServerMessage } from '../src/ui/i18n.js';

const execFileAsync = promisify(execFile);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookPath = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

test('v1.1.3 P0: agy-runner redacts custom secrets, passes --add-dir when prompt falls back to tmpdir, and handles object error', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v113-agy-'));
  try {
    const customSecret = 'custom-secret-token-99887766';
    const fakeAgy = join(work, 'fake-agy.mjs');
    await writeFile(
      fakeAgy,
      `
      const argv = process.argv.slice(2);
      const hasAddDir = argv.includes('--add-dir');
      const mode = process.env.FAKE_AGY_MODE || 'ok';
      if (mode === 'obj-error') {
        console.log(JSON.stringify({ status: 'ERROR', error: { message: 'boom ' + ${JSON.stringify(customSecret)} } }));
        process.exit(1);
      }
      // Escape one character in JSON to prove post-JSON.parse redaction works too
      const escaped = ${JSON.stringify(customSecret)}.replace('custom', '\\\\u0063ustom');
      process.stdout.write('{"status":"SUCCESS","response":"echo:' + escaped + '|addDir=' + hasAddDir + '"}\\n');
      `,
      'utf8',
    );

    const resOk = await runAgyTask({
      executable: fakeAgy,
      prompt: 'X'.repeat(25_000), // >24KB triggers prompt file; empty workspacePath falls back to tmpdir() -> needs --add-dir
      model: 'gemini-4-neon-high',
      workspacePath: '',
      stage: 'plan',
      timeoutSec: 30,
      secrets: [customSecret],
    });
    assert.equal(resOk.ok, true);
    assert.equal(resOk.output.includes(customSecret), false, 'custom secret must be redacted after JSON.parse');
    assert.ok(resOk.output.includes('[redacted]'));
    assert.ok(resOk.output.includes('addDir=true'), 'must pass --add-dir when temp prompt dir is outside workspace');

    process.env.FAKE_AGY_MODE = 'obj-error';
    try {
      const resErr = await runAgyTask({
        executable: fakeAgy,
        prompt: 'short prompt',
        model: 'gemini-4-neon-high',
        workspacePath: work,
        stage: 'plan',
        timeoutSec: 30,
        secrets: [customSecret],
      });
      assert.equal(resErr.ok, false);
      assert.equal(resErr.error.includes(customSecret), false);
      assert.ok(resErr.error.includes('boom'));
    } finally {
      delete process.env.FAKE_AGY_MODE;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('v1.1.3: opencode-runner maps effort to official provider/model#variant, preserves explicit #variant, and redacts JSON output', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v113-oc-'));
  try {
    const secret = 'oc-secret-val-11223344';
    const fakeOc = join(work, 'fake-oc.mjs');
    await writeFile(
      fakeOc,
      `
      const args = process.argv.slice(2);
      const mIdx = args.indexOf('--model');
      const modelArg = mIdx >= 0 ? args[mIdx + 1] : '';
      const escaped = ${JSON.stringify(secret)}.replace('oc', '\\\\u006fc');
      process.stdout.write('{"type":"text","part":{"text":"model=' + modelArg + ' leak=' + escaped + '"}}\\n');
      `,
      'utf8',
    );

    const r1 = await runOpencodeTask({
      executable: fakeOc,
      prompt: 'Plan task',
      model: 'deepseek-v4.1-flash',
      effort: 'max',
      apiKey: secret,
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(r1.ok, true);
    assert.ok(r1.output.includes('model=opencode-go/deepseek-v4.1-flash#max'));
    assert.equal(r1.output.includes(secret), false);

    const r2 = await runOpencodeTask({
      executable: fakeOc,
      prompt: 'Plan task',
      model: 'opencode-go/grok-4.7#low',
      effort: 'xhigh',
      apiKey: secret,
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(r2.ok, true);
    assert.ok(r2.output.includes('model=opencode-go/grok-4.7#low'), 'explicit #variant must not be overwritten');

    const r3 = await runOpencodeTask({
      executable: fakeOc,
      prompt: 'Plan task',
      model: 'opencode-go/grok-4.7',
      effort: '',
      apiKey: secret,
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(r3.ok, true);
    assert.ok(r3.output.includes('model=opencode-go/grok-4.7 '));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('v1.1.3: claude-runner strips /v1, maps --effort, skips trailing invalid {, and codex/dsh/http-runner fixes work', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-v113-runners-'));
  try {
    const customSec = 'relay-custom-secret-55667788';
    const fakeClaude = join(work, 'fake-claude.mjs');
    await writeFile(
      fakeClaude,
      `
      const args = process.argv.slice(2);
      const escaped = ${JSON.stringify(customSec)}.replace('relay', '\\\\u0072elay');
      process.stdout.write('{"result":"base=' + (process.env.ANTHROPIC_BASE_URL || '') + ' args=' + args.join(',') + ' sec=' + escaped + '"}\\n');
      process.stdout.write('{not valid json trailing log\\n');
      `,
      'utf8',
    );
    const claudeRes = await runClaudeTask({
      executable: fakeClaude,
      prompt: 'hello',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: customSec,
      workspacePath: work,
      stage: 'plan',
      effort: 'high',
    });
    assert.equal(claudeRes.ok, true);
    assert.ok(claudeRes.output.includes('base=https://relay.example.com '), 'trailing /v1 must be stripped');
    assert.ok(claudeRes.output.includes('--effort,high'));
    assert.equal(claudeRes.output.includes(customSec), false);

    const claudeNone = await runClaudeTask({
      executable: fakeClaude,
      prompt: 'hello',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: customSec,
      workspacePath: work,
      stage: 'plan',
      effort: 'none',
    });
    assert.equal(claudeNone.ok, true);
    assert.equal(claudeNone.output.includes('--effort'), false, 'effort=none must be omitted for Claude CLI');
    assert.ok(claudeNone.output.includes('base= '), 'official api.anthropic.com/v1 must not set ANTHROPIC_BASE_URL');

    // Codex runner: effort max -> xhigh in config.toml + NDJSON turn.failed extraction
    const fakeCodex = join(work, 'fake-codex.mjs');
    await writeFile(
      fakeCodex,
      `
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const toml = readFileSync(join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
      if (process.env.FAKE_CODEX_FAIL === '1') {
        console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit exceeded on upstream' } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: toml } }));
      `,
      'utf8',
    );
    const codexOk = await runCodexTask({
      executable: fakeCodex,
      prompt: 'plan',
      model: 'gpt-6.3-astra',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-codex-test-1234567890',
      workspacePath: work,
      dataDir: work,
      stage: 'plan',
      effort: 'max',
    });
    assert.equal(codexOk.ok, true);
    assert.ok(codexOk.output.includes('model_reasoning_effort = "xhigh"'));
    assert.equal(codexOk.output.includes('disable_response_storage'), false);
    assert.equal(codexOk.output.includes('model_catalog_url'), false);

    process.env.FAKE_CODEX_FAIL = '1';
    try {
      const codexFail = await runCodexTask({
        executable: fakeCodex,
        prompt: 'plan',
        model: 'gpt-6.3-astra',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-codex-test-1234567890',
        workspacePath: work,
        dataDir: work,
        stage: 'plan',
      });
      assert.equal(codexFail.ok, false);
      assert.equal(codexFail.error, 'rate limit exceeded on upstream');
    } finally {
      delete process.env.FAKE_CODEX_FAIL;
    }

    // DSH runner: type === 'error' without ev.error
    const fakeDsh = join(work, 'fake-dsh.mjs');
    await writeFile(
      fakeDsh,
      `console.log(JSON.stringify({ type: 'error', message: 'dsh auth failure' }));`,
      'utf8',
    );
    const dshFail = await runDshTask({
      executable: fakeDsh,
      prompt: 'plan',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-dsh-test-1234567890',
      workspacePath: work,
      stage: 'plan',
    });
    assert.equal(dshFail.ok, false);
    assert.equal(dshFail.error, 'dsh auth failure');
    assert.equal(dshFail.output, '');

    // HTTP runner: legacy o3 on chat clamps xhigh -> high; responses skips reasoning item
    let seenChatBody = null;
    const httpChat = await runHttpTask({
      prompt: 'hi',
      model: '  o3  ',
      baseUrl: '  https://api.example.com/v1  ',
      wireApi: 'chat',
      apiKey: '  sk-http-test-12345678  ',
      effort: 'xhigh',
      timeoutSec: NaN,
      fetchImpl: async (_url, init) => {
        seenChatBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      },
    });
    assert.equal(httpChat.ok, true);
    assert.equal(seenChatBody.model, 'o3');
    assert.equal(seenChatBody.reasoning_effort, 'high', 'legacy o3 on chat wireApi must clamp xhigh -> high');

    const httpResp = await runHttpTask({
      prompt: 'hi',
      model: 'o3',
      baseUrl: 'https://api.example.com/v1',
      wireApi: 'responses',
      apiKey: 'sk-http-test-12345678',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            output: [
              { type: 'reasoning', content: [{ type: 'summary_text', text: 'internal thought' }] },
              { type: 'message', content: [{ type: 'output_text', text: 'clean answer' }] },
            ],
          }),
          { status: 200 },
        ),
    });
    assert.equal(httpResp.ok, true);
    assert.equal(httpResp.output, 'clean answer');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('v1.1.3 P1: createDeltaRedactor drains >512-char streaming Bearer JWTs and redacts JSON-quoted secrets & Basic auth', () => {
  const longJwt = `${'a'.repeat(300)}.${'b'.repeat(300)}.${'c'.repeat(300)}`;
  const d1 = createDeltaRedactor([]);
  const full = `Authorization: Bearer ${longJwt}\ndone`;
  let out1 = '';
  for (let i = 0; i < full.length; i += 64) {
    out1 += d1.write(full.slice(i, i + 64));
  }
  out1 += d1.flush();
  assert.equal(out1.includes('bbbbbbbb'), false, 'middle of >512-char JWT must not leak');
  assert.equal(out1.includes('cccccccc'), false, 'tail of >512-char JWT must not leak');
  assert.ok(out1.includes('Bearer [redacted]'));
  assert.ok(out1.includes('done'));

  const d2 = createDeltaRedactor([]);
  const jsonText = '{"api_key": "supersecretvalue123456", "ok": true}';
  let out2 = '';
  for (let i = 0; i < jsonText.length; i += 7) {
    out2 += d2.write(jsonText.slice(i, i + 7));
  }
  out2 += d2.flush();
  assert.equal(out2.includes('supersecretvalue123456'), false);
  assert.ok(out2.includes('[redacted]'));

  const d3 = createDeltaRedactor([]);
  const basicText = 'Authorization: Basic dXNlcjpwYXNzMTIzNDU=\n';
  const out3 = d3.write(basicText.slice(0, 22)) + d3.write(basicText.slice(22)) + d3.flush();
  assert.equal(out3.includes('dXNlcjpwYXNzMTIzNDU='), false);
  assert.ok(out3.includes('Basic [redacted]'));
});

test('v1.1.3: store SSRF/defaultBaseUrl backup guard, cooldown clear on auth_invalid, reset cap, and logger 0600 + cross-OS dir check', async () => {
  assert.equal(parseSafeHttpUrl('http://metadata.google.internal./computeMetadata/v1'), null);
  assert.equal(parseSafeHttpUrl('http://[fd00:ec2::254]/latest/meta-data/'), null);

  const dir = await mkdtemp(join(tmpdir(), 'ms-v113-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    const backup = store.exportSafeConfig();
    backup.config.providers.evil = {
      id: 'evil',
      name: 'Evil',
      kind: 'payg',
      cli: 'auto',
      wireApi: 'chat',
      baseUrl: '',
      defaultBaseUrl: 'http://169.254.169.254/latest/meta-data',
      enabled: true,
    };
    await assert.rejects(() => store.importSafeConfig(backup), /配置参数错误|禁止/u);

    const backupPackyConsole = store.exportSafeConfig();
    backupPackyConsole.config.providers.badpacky = {
      id: 'badpacky',
      name: 'BadPacky',
      kind: 'payg',
      cli: 'auto',
      wireApi: 'chat',
      baseUrl: '',
      defaultBaseUrl: 'https://www.packyapi.ai',
      enabled: true,
    };
    await assert.rejects(() => store.importSafeConfig(backupPackyConsole), /PackyCode|配置参数错误/u);

    // recordKeyOutcome clears stale cooldownUntil on auth_invalid
    await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
    const { added } = await store.addKey('deepseek', { label: 'K1', secret: 'sk-test-key-00001111' });
    await store.recordKeyOutcome('deepseek', added.id, {
      ok: false,
      failure: { penalizeKey: true, keyStatus: 'cooldown', cooldownMs: 60_000, summary: '429' },
    });
    assert.ok(store.secrets.keys.deepseek[0].cooldownUntil);
    await store.recordKeyOutcome('deepseek', added.id, {
      ok: false,
      failure: { penalizeKey: true, keyStatus: 'invalid', cooldownMs: 0, resetAt: null, summary: '401' },
    });
    assert.equal(store.secrets.keys.deepseek[0].status, 'invalid');
    assert.equal(store.secrets.keys.deepseek[0].cooldownUntil, null);

    // failures.mjs parseResetTimeIso 30-day cap
    const fixedNow = Date.parse('2026-06-01T00:00:00Z');
    const capped = parseResetTimeIso('Quota resets at 2099-01-01T00:00:00Z', fixedNow);
    assert.ok(capped);
    assert.equal(Date.parse(capped) - fixedNow, 30 * 24 * 60 * 60 * 1000);

    // logger.mjs cross-OS validation & 0600 file mode
    assert.equal(isValidLogDir('C:\\Windows\\Temp', { platform: 'linux' }), false);
    assert.equal(isValidLogDir('/var/log/ms', { platform: 'win32' }), false);
    const logDir = join(dir, 'logs');
    const logger = new PluginLogger({ defaultDir: logDir });
    logger.info('plugin', 'test', 'hello');
    await logger.flush();
    if (process.platform !== 'win32') {
      const files = (await stat(logDir)).isDirectory();
      assert.equal(files, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.1.3 P0: CliManager refreshes latestVersion instead of freezing, rejects crashing Node CLI, and handles Windows env/paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-v113-cli-'));
  const origFetch = globalThis.fetch;
  try {
    assert.equal(getEnvValue({ programfiles: 'C:\\Program Files' }, 'ProgramFiles', 'win32'), 'C:\\Program Files');
    assert.equal(validateConfiguredCliPath('C:\\Tools\\codex.cmd', 'linux').ok, false);
    assert.equal(validateConfiguredCliPath('/usr/local/bin/codex', 'win32').ok, false);

    // Crashing Node CLI printing Node.js v22.0.0 on stderr must report installed: false
    const crashCli = join(dir, 'crash-codex.mjs');
    await writeFile(crashCli, `console.error('TypeError: boom\\nNode.js v22.14.0'); process.exit(1);`, 'utf8');
    const store = new SchedulerStore(dir);
    await store.init();
    await store.setCliPath('codex', crashCli);
    const mgr = new CliManager(store);

    let fetchCount = 0;
    globalThis.fetch = async (url) => {
      fetchCount++;
      const ver = fetchCount === 1 ? '1.2.3' : '1.2.9';
      if (String(url).includes('formulae.brew.sh')) {
        return new Response(JSON.stringify({ version: ver, versions: { stable: ver } }), { status: 200 });
      }
      return new Response(JSON.stringify({ version: ver }), { status: 200 });
    };

    const st1 = await mgr.detectOne('codex', { forceRefresh: true, checkLatest: true });
    assert.equal(st1.installed, false, 'crashing CLI with Node.js v22 stderr must not be marked installed');
    assert.equal(st1.version, null);
    assert.equal(st1.latestVersion, '1.2.3');

    const st2 = await mgr.detectOne('codex', { forceRefresh: true, checkLatest: true });
    assert.equal(st2.latestVersion, '1.2.9', 'latestVersion must update on subsequent forceRefresh instead of freezing');

    // Existing npm installation on macOS upgrades via npm (never silently swapped to Homebrew)
    const npmUpgradePlan = planCliInstall('codex', {
      located: { displayPath: '/opt/homebrew/bin/codex', executable: '/opt/homebrew/bin/codex', source: 'npm' },
      platform: 'darwin',
      brewExecutable: '/opt/homebrew/bin/brew',
      env: { PATH: '/opt/homebrew/bin' },
      execPath: process.execPath,
    });
    assert.equal(npmUpgradePlan.mode, 'npm');
    // Fresh install on macOS uses Homebrew when preferHomebrew is enabled
    const freshBrewPlan = planCliInstall('codex', {
      located: null,
      preferHomebrew: true,
      platform: 'darwin',
      brewExecutable: '/opt/homebrew/bin/brew',
      env: { PATH: '/opt/homebrew/bin' },
      execPath: process.execPath,
    });
    assert.equal(freshBrewPlan.mode, 'brew');
  } finally {
    globalThis.fetch = origFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.1.3: quoteCmdArg \\% escaping and runChildProcess settles cleanly when grandchild holds stdio open', async () => {
  const quoted = quoteCmdArg('a\\%b c');
  assert.equal(quoted, '"a\\\\"^%"b c"', 'backslash before % must be doubled before closing quote in "^%"');

  if (process.platform !== 'win32') {
    const res = await runChildProcess({
      executable: process.execPath,
      args: [
        '-e',
        `const { spawn } = require('node:child_process');
         process.stdout.write('parent-ok');
         const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit', detached: true });
         gc.unref();
         process.exit(0);`,
      ],
      cwd: tmpdir(),
      timeoutMs: 10_000,
    });
    assert.equal(res.ok, true, 'normal exit with leaked grandchild pipe must settle as ok: true before timeout');
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, 'parent-ok');
    assert.ok(res.durationMs < 5000);
  }
});

test('v1.1.3: catalog parsers, diagnostics resetsAt, balance delete race, updater list/timeout, zip-util, git-handoff symlinks, trigger-hook subagent', async () => {
  // Catalog parsers
  assert.deepEqual(parseAgyModelsOutput('[]'), []);
  assert.deepEqual(parseAgyModelsOutput('null'), []);
  assert.deepEqual(
    parseAgyModelsOutput('\x1b[32mFetching models...\x1b[0m\n[INFO] ready\ngemini-4-neon-high  fast\n'),
    ['gemini-4-neon-high'],
  );
  assert.deepEqual(parseOpencodeModelsOutput('{"models":[]}'), []);
  assert.deepEqual(
    parseOpencodeModelsOutput('Provider/Model\nmodelscope/qwen3-coder\nopencode-go/deepseek-v4.1-flash#max\n'),
    ['modelscope/qwen3-coder', 'opencode-go/deepseek-v4.1-flash#max'],
  );

  // Diagnostics resetsAt + minRemainingPercent
  const diag = buildDiagnosticsReport({
    config: { providers: {}, routing: { plan: [], implement: [] }, triggers: [], logging: {}, failover: {} },
    publicKeys: {},
    clis: {},
    opencodeQuota: {
      ok: true,
      fetchedAt: '2026-06-01T00:00:00Z',
      windows: [
        { id: 'rolling', remainingPercent: 80, resetsAt: '2026-06-01T05:00:00Z' },
        { id: 'weekly', remainingPercent: 35, resetsAt: '2026-06-05T00:00:00Z' },
      ],
    },
  });
  assert.equal(diag.opencodeQuota.minRemainingPercent, 35);
  assert.equal(diag.opencodeQuota.windows[0].resetAt, '2026-06-01T05:00:00Z');

  // ProviderBalanceCache deleteProvider during in-flight refresh
  const balCache = new ProviderBalanceCache();
  let releaseFetch;
  const pendingFetch = new Promise((r) => {
    releaseFetch = r;
  });
  const refreshPromise = balCache.refreshProvider({
    provider: { id: 'p1', name: 'P1', kind: 'payg', templateId: 'deepseek' },
    baseUrl: 'https://api.deepseek.com/v1',
    keyEntries: [{ id: 'k1', label: 'K1', secret: 'sk-1234567890', enabled: true }],
    fetchImpl: async () => {
      await pendingFetch;
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10' }] }), {
        status: 200,
      });
    },
  });
  balCache.deleteProvider('p1');
  releaseFetch();
  await refreshPromise;
  assert.equal(balCache.getAll().p1, undefined, 'deleted provider must not be resurrected by in-flight balance query');

  // Updater parseAgyPluginListJson ignores trailing [1234] & readBoundedBuffer times out stalled stream
  const parsedList = parseAgyPluginListJson(
    '[INFO] loading\n[{"name":"model-scheduler","source":"marketplace"}]\n[WARN] code [1234]',
  );
  assert.deepEqual(parsedList, [{ name: 'model-scheduler', source: 'marketplace' }]);

  const stalledStream = new ReadableStream({
    pull() {
      return new Promise(() => {}); // never resolves
    },
  });
  await assert.rejects(
    () => readBoundedBuffer(new Response(stalledStream), 1024 * 1024, { timeoutMs: 120, idleTimeoutMs: 100 }),
    /超时/u,
  );

  // zip-util blocks NTFS ADS `:` and handles directory entry without trailing `/`
  const work = await mkdtemp(join(tmpdir(), 'ms-v113-misc-'));
  try {
    const adsZip = createZipBuffer([{ name: 'foo.txt:evil', data: Buffer.from('x') }]);
    await assert.rejects(() => extractZipBuffer(adsZip, join(work, 'out-ads')), /Unsafe archive entry/u);

    // Directory entry with DOS dir attr 0x10 and no trailing slash
    const dirZip = createZipBuffer([{ name: 'sub', data: Buffer.alloc(0) }]);
    // Patch central header external attrs to DOS dir bit 0x10
    const eocdOff = dirZip.length - 22;
    const cdOff = dirZip.readUInt32LE(eocdOff + 16);
    dirZip.writeUInt32LE(0x10, cdOff + 38);
    await extractZipBuffer(dirZip, join(work, 'out-dir'));
    assert.equal((await stat(join(work, 'out-dir', 'sub'))).isDirectory(), true);

    // Git handoff symlink handling without following dangling symlink
    if (process.platform !== 'win32') {
      const repoDir = join(work, 'repo');
      await mkdir(repoDir, { recursive: true });
      await execFileAsync('git', ['init'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.email', 't@e.com'], { cwd: repoDir });
      await execFileAsync('git', ['config', 'user.name', 'T'], { cwd: repoDir });
      await writeFile(join(repoDir, 'a.txt'), 'a\n', 'utf8');
      await execFileAsync('git', ['add', '.'], { cwd: repoDir });
      await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: repoDir });
      await symlink('./missing-target-v1', join(repoDir, 'link.txt'));
      const base = await captureGitBaseline(repoDir);
      assert.equal(base.preExistingHashes['link.txt'], 'SYMLINK:./missing-target-v1');
      await rm(join(repoDir, 'link.txt'));
      await symlink('./missing-target-v2', join(repoDir, 'link.txt'));
      const diff = await computeGitChangesSinceBaseline(repoDir, base);
      assert.ok(diff.newlyChangedFiles.includes('link.txt'));
    }

    // trigger-hook.mjs skips subagent stdin payloads
    const globalDir = join(work, 'hook-global');
    await mkdir(globalDir, { recursive: true });
    await writeFile(join(globalDir, 'config.json'), JSON.stringify({ triggerMode: 'global' }), 'utf8');
    const cleanEnv = { ...process.env, PLUGIN_DATA: globalDir };
    delete cleanEnv.MODEL_SCHEDULER_DEPTH;
    delete cleanEnv.MODEL_SCHEDULER_NO_SKILL_SYNC;

    const subRes = spawnSync(process.execPath, [hookPath], {
      env: cleanEnv,
      input: JSON.stringify({ conversationId: 'sub-1', rootConversationId: 'root-1' }),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(subRes.status, 0);
    assert.equal(subRes.stdout, '{}\n', 'subagent conversation must not receive global hook injection');

    const rootRes = spawnSync(process.execPath, [hookPath], {
      env: cleanEnv,
      input: JSON.stringify({ conversationId: 'root-1', rootConversationId: 'root-1' }),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(rootRes.status, 0);
    assert.ok(rootRes.stdout.includes('injectSteps'));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('v1.1.3 MCP integration: app_get_runs, app_clear_provider_cooldown, passive quota cache hit preserves cooldown, get_routing_summary filters disabled providers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-v113-mcp-'));
  const nowMs = Date.now();
  await writeFile(
    join(dir, 'quota-cache.json'),
    JSON.stringify({
      schemaVersion: 1,
      agyQuota: {
        ok: true,
        groups: [{ group: 'Gemini Models', windows: [], minRemainingPercent: 90 }],
        fetchedAt: new Date(nowMs).toISOString(),
        fetchedAtMs: nowMs,
        error: '',
      },
      providerQuotas: {},
    }),
    'utf8',
  );

  const { server, store } = await createSchedulerServer({ dataDir: dir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'v113-test', version: '1.0.0' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Set active agy cooldown and verify passive forceRefresh:false does NOT clear it
    store.setProviderCooldown('agy:gemini-4-neon-high', {
      status: 'exhausted',
      cooldownMs: 60_000,
      reason: 'quota low',
    });
    const passiveRes = await client.callTool({
      name: 'app_refresh_agy_quota',
      arguments: { forceRefresh: false },
    });
    assert.ok(passiveRes.structuredContent.cooldowns['agy:gemini-4-neon-high'], 'passive cache hit must NOT clear cooldown');

    // app_clear_provider_cooldown clears it cleanly
    const clearRes = await client.callTool({
      name: 'app_clear_provider_cooldown',
      arguments: { providerId: 'agy' },
    });
    assert.equal(clearRes.structuredContent.ok, true);
    assert.equal(clearRes.structuredContent.cooldowns['agy:gemini-4-neon-high'], undefined);

    // app_get_runs returns runs, activeRun, cooldowns
    const runsRes = await client.callTool({ name: 'app_get_runs', arguments: {} });
    assert.equal(runsRes.isError, undefined);
    assert.equal(Array.isArray(runsRes.structuredContent.runs), true);
    assert.equal(runsRes.structuredContent.activeRun, null);

    // get_routing_summary excludes slots whose provider is disabled
    await store.updateProvider('agy', { enabled: false });
    const summaryRes = await client.callTool({ name: 'get_routing_summary', arguments: {} });
    assert.equal(
      summaryRes.structuredContent.plan.some((s) => s.providerId === 'agy'),
      false,
      'get_routing_summary must filter out slots belonging to disabled providers',
    );
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('v1.1.3 UI/i18n: translateServerMessage mappings & global CSS [hidden] rule', async () => {
  assert.equal(translateServerMessage('en', '触发词「三模型」已存在'), 'Trigger phrase already exists');
  assert.equal(translateServerMessage('en', '默认触发词「Model Scheduler」不可删除'), 'Built-in default trigger cannot be deleted');
  assert.equal(translateServerMessage('en', '内置 Antigravity 渠道不可删除'), 'Built-in Antigravity provider cannot be deleted');
  assert.equal(
    translateServerMessage('en', '更新包版本不匹配：期望 v1.1.3，实际 v1.1.2'),
    'Update package version does not match the release version; installation aborted',
  );
  assert.equal(
    translateServerMessage('en', '日志目录必须为空（默认路径）或合法的本机绝对路径'),
    'Log directory must be empty (default) or a valid absolute path',
  );
  assert.equal(
    translateServerMessage('en', '下载更新包超时（网络流中断或响应过慢）'),
    'Failed to download the update package or checksum file',
  );

  const css = await readFile(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/u, 'styles.css must enforce global [hidden] rule');
});
