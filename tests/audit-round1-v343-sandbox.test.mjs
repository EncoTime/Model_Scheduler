import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import {
  CodexQuotaCache,
  DEFAULT_PLUGIN_VERSION,
  fetchCodexAccountQuota,
  parseCodexRateLimitsPayload,
} from '#codex/codex-quota.mjs';
import { createCodexExtensions } from '#codex/ui/codex-extensions.js';
import { FORBIDDEN_AGY_PATTERNS } from '#compliance/verify-agy-boundary.mjs';
import { FORBIDDEN_DSH_PATTERNS } from '#compliance/verify-dsh-boundary.mjs';
import { FORBIDDEN_HERMES_PATTERNS } from '#compliance/verify-hermes-boundary.mjs';
import { FORBIDDEN_OPENCODE_PATTERNS } from '#compliance/verify-opencode-boundary.mjs';
import { FORBIDDEN_PI_PATTERNS } from '#compliance/verify-pi-boundary.mjs';
import { AgyQuotaCache } from '#core/agy-quota.mjs';
import { fetchAgyUsageFromCli, readAgyCliSettings } from '#core/runners/agy-runner.mjs';
import {
  ensureEssentialPlatformEnv,
  resolveChildSpawnSpec,
  resolveSafeHomedir,
} from '#core/runners/base.mjs';
import { buildPiNativeEnv } from '#core/runners/pi-runner.mjs';
import { createDshExtensions } from '#dsh/client/dsh-extensions.js';

function createFakeSpawn(onSpawn) {
  return (command, args, opts) => {
    const child = new EventEmitter();
    child.pid = 0;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => onSpawn({ command, args, opts, child }));
    return child;
  };
}

describe('Round-1 & Round-2 v3.4.3 sandbox audit regression suite', () => {
  it('R1-P1-1: AgyQuotaCache clears stale ok groups on persistent not_signed_in / cli_missing but keeps them on transient query_failed', async () => {
    const updates = [];
    let nextRes = {
      ok: true,
      groups: [{ group: 'Gemini Models', minRemainingPercent: 80, windows: [] }],
      authMode: 'account',
      errorCode: '',
      error: '',
    };
    const cache = new AgyQuotaCache(async () => nextRes, {
      onUpdate: (snap) => updates.push(snap),
    });

    const first = await cache.getQuota({ forceRefresh: true });
    assert.equal(first.ok, true);
    assert.equal(first.groups.length, 1);
    assert.equal(updates.length, 1);

    nextRes = { ok: false, groups: [], authMode: 'account', errorCode: 'query_failed', error: 'temporary timeout' };
    cache.snapshot.fetchedAtMs = Date.now() - 15_000;
    const transient = await cache.getQuota({ forceRefresh: true });
    assert.equal(transient.ok, true);
    assert.equal(transient.groups.length, 1);
    assert.equal(transient.errorCode, 'query_failed');
    assert.equal(updates.length, 1);

    nextRes = { ok: false, groups: [], authMode: 'account', errorCode: 'not_signed_in', error: 'Please sign in' };
    cache.snapshot.fetchedAtMs = Date.now() - 15_000;
    const signedOut = await cache.getQuota({ forceRefresh: true });
    assert.equal(signedOut.ok, false);
    assert.equal(signedOut.groups.length, 0);
    assert.equal(signedOut.errorCode, 'not_signed_in');
    assert.equal(updates.length, 2);

    nextRes = { ok: true, groups: [{ group: 'Claude Models', minRemainingPercent: 50, windows: [] }], authMode: 'account' };
    await cache.getQuota({ forceRefresh: true });
    nextRes = { ok: false, groups: [], authMode: 'account', errorCode: 'cli_missing', error: 'Not installed' };
    cache.snapshot.fetchedAtMs = Date.now() - 15_000;
    const missing = await cache.getQuota({ forceRefresh: true });
    assert.equal(missing.ok, false);
    assert.equal(missing.groups.length, 0);
    assert.equal(missing.errorCode, 'cli_missing');
  });

  it('R1-P1-2: fetchAgyUsageFromCli rejects exit-0 sign-in notices and JSON error envelopes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ms-r1-agy-'));
    try {
      const cases = [
        {
          name: 'plain-not-signed-in.mjs',
          script: "console.log('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.');\n",
          expectedCode: 'not_signed_in',
        },
        {
          name: 'json-status-error.mjs',
          script: "console.log(JSON.stringify({ status: 'error', error: 'rate limit lookup failed' }));\n",
          expectedCode: 'query_failed',
        },
        {
          name: 'json-is-error.mjs',
          script: "console.log(JSON.stringify({ is_error: true, error: 'Please sign in first' }));\n",
          expectedCode: 'not_signed_in',
        },
        {
          name: 'json-errors-array.mjs',
          script: "console.log(JSON.stringify({ errors: [{ message: 'service unavailable' }] }));\n",
          expectedCode: 'query_failed',
        },
        {
          name: 'json-http-401.mjs',
          script: "console.log(JSON.stringify({ data: { status: 401, message: 'Unauthorized' } }));\n",
          expectedCode: 'query_failed',
        },
      ];
      for (const tc of cases) {
        const scriptPath = join(dir, tc.name);
        writeFileSync(scriptPath, tc.script, 'utf8');
        const res = await fetchAgyUsageFromCli({
          async resolveExecutable() {
            return { executable: scriptPath };
          },
        });
        assert.equal(res.ok, false, `${tc.name} must return ok: false`);
        assert.deepEqual(res.groups, [], `${tc.name} must return empty groups`);
        assert.equal(res.errorCode, tc.expectedCode, `${tc.name} errorCode mismatch`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1-P1-3: ensureEssentialPlatformEnv & resolveChildSpawnSpec handle Win32 case-colliding empty keys and USERPROFILE', () => {
    const winEnv = ensureEssentialPlatformEnv(
      {
        ComSpec: '',
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
        SystemRoot: '',
        SYSTEMROOT: 'D:\\Windows',
        USERPROFILE: 'C:\\Users\\DemoUser',
      },
      { platform: 'win32', home: 'C:\\Users\\FallbackUser' },
    );
    assert.equal(Object.hasOwn(winEnv, 'ComSpec'), false);
    assert.equal(winEnv.COMSPEC, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(Object.hasOwn(winEnv, 'SystemRoot'), false);
    assert.equal(winEnv.SYSTEMROOT, 'D:\\Windows');
    assert.equal(winEnv.APPDATA, 'C:\\Users\\DemoUser\\AppData\\Roaming');
    assert.equal(winEnv.LOCALAPPDATA, 'C:\\Users\\DemoUser\\AppData\\Local');
    assert.equal(winEnv.HOMEDRIVE, 'C:');
    assert.equal(winEnv.HOMEPATH, '\\Users\\DemoUser');

    const spec = resolveChildSpawnSpec(
      'C:\\Tools\\demo.cmd',
      ['--version'],
      { ComSpec: '', COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
      { platform: 'win32' },
    );
    assert.equal(spec.command, 'C:\\Windows\\System32\\cmd.exe');
  });

  it('R1-P1-4: resolveSafeHomedir & ensureEssentialPlatformEnv recover when HOME is empty on POSIX; readAgyCliSettings ignores CWD decoy', () => {
    if (process.platform === 'win32') return;
    const prevHome = process.env.HOME;
    const prevCwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'ms-r1-home-'));
    try {
      mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
      writeFileSync(
        join(dir, '.gemini', 'antigravity-cli', 'settings.json'),
        JSON.stringify({ modelProvider: 'gemini-api-key' }),
        'utf8',
      );
      process.chdir(dir);
      process.env.HOME = '';
      const recovered = resolveSafeHomedir();
      assert.ok(recovered.length > 0, 'resolveSafeHomedir must recover real home dir');
      const patched = ensureEssentialPlatformEnv({ HOME: '' }, { platform: process.platform });
      assert.equal(patched.HOME, recovered);

      const settings = readAgyCliSettings('');
      assert.equal(typeof settings.authMode, 'string');
      if (recovered !== dir) {
        assert.notEqual(settings.modelProvider, 'gemini-api-key');
      }
    } finally {
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R1-P1-5: buildPiNativeEnv & cli-manager buildSanitizedCliEnv apply ensureEssentialPlatformEnv', () => {
    if (process.platform !== 'win32') {
      const prevHome = process.env.HOME;
      try {
        process.env.HOME = '';
        const piEnv = buildPiNativeEnv();
        assert.ok(String(piEnv.HOME || '').trim().length > 0);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    }
    const cliManagerSrc = readFileSync(join(process.cwd(), 'packages/core/src/cli-manager.mjs'), 'utf8');
    const fnIdx = cliManagerSrc.indexOf('function buildSanitizedCliEnv');
    assert.ok(fnIdx > -1);
    const body = cliManagerSrc.slice(fnIdx, fnIdx + 600);
    assert.match(body, /ensureEssentialPlatformEnv\s*\(/u);
  });

  it('R1-P1-6: missing rateLimits payload for ChatGPT fails instead of clobbering cache; account=null / apiKey finalize early', async () => {
    const parsedMissing = parseCodexRateLimitsPayload({
      accountResp: { account: { type: 'chatgpt', planType: 'plus' } },
      rateLimitsResp: null,
      rateLimitsError: null,
    });
    assert.equal(parsedMissing.ok, false);
    assert.equal(parsedMissing.signedIn, true);
    assert.equal(parsedMissing.authMode, 'chatgpt');
    assert.equal(parsedMissing.errorCode, 'query_failed');

    const mockCli = {
      async resolveExecutable() {
        return { executable: 'codex' };
      },
    };

    const timedOutRes = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 500,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
            } else if (msg.id === 2) {
              child.stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { account: { type: 'chatgpt', planType: 'plus' } } })}\n`,
              );
            }
          }
        });
      }),
    });
    assert.equal(timedOutRes.ok, false);
    assert.equal(timedOutRes.signedIn, true);
    assert.equal(timedOutRes.error, 'Codex usage query timed out.');

    const cache = new CodexQuotaCache(async () => timedOutRes, {
      initialSnapshot: {
        ok: true,
        signedIn: true,
        authMode: 'chatgpt',
        planType: 'plus',
        buckets: [{ limitId: 'codex', limitName: 'Codex', windows: [{ window: '5h', remainingPercent: 77 }] }],
        fetchedAt: new Date(Date.now() - 200_000).toISOString(),
        fetchedAtMs: Date.now() - 200_000,
      },
    });
    const after = await cache.getQuota({ forceRefresh: true });
    assert.equal(after.ok, true);
    assert.equal(after.buckets.length, 1);
    assert.equal(after.lastError, 'Codex usage query timed out.');

    const started = Date.now();
    const signedOutRes = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 5_000,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
            } else if (msg.id === 2) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { account: null } })}\n`);
            }
          }
        });
      }),
    });
    assert.equal(signedOutRes.ok, false);
    assert.equal(signedOutRes.errorCode, 'not_signed_in');
    assert.ok(Date.now() - started < 2_000, 'should finalize promptly on account=null');
  });

  it('R1-P1-7: fetchCodexAccountQuota decodes split multi-byte UTF-8 chunks in stdout and stderr without U+FFFD corruption', async () => {
    const mockCli = {
      async resolveExecutable() {
        return { executable: 'codex' };
      },
    };
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: {
        rateLimits: {
          limitId: 'codex',
          limitName: '额度',
          primary: { usedPercent: 20, windowDurationMins: 300 },
        },
      },
    }) + '\n';
    const fullBuf = Buffer.from(payload, 'utf8');
    const splitAt = fullBuf.indexOf(Buffer.from('额度', 'utf8')) + 1;
    const partA = fullBuf.subarray(0, splitAt);
    const partB = fullBuf.subarray(splitAt);

    const res = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 3_000,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
            } else if (msg.id === 2) {
              child.stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { account: { type: 'chatgpt', planType: 'plus' } } })}\n`,
              );
            } else if (msg.id === 3) {
              child.stdout.write(partA);
              setImmediate(() => child.stdout.write(partB));
            }
          }
        });
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.buckets[0]?.limitName, '额度');

    const stderrErrBuf = Buffer.from('额度异常', 'utf8');
    const stderrSplit = stderrErrBuf.subarray(0, 1);
    const stderrRest = stderrErrBuf.subarray(1);
    const stderrRes = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 3_000,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stderr.write(stderrSplit);
              setImmediate(() => {
                child.stderr.write(stderrRest);
                child.emit('close', 1);
              });
            }
          }
        });
      }),
    });
    assert.equal(stderrRes.ok, false);
    assert.equal(stderrRes.error, '额度异常');
    assert.equal(stderrRes.error.includes('\uFFFD'), false);
  });

  it('R2-P1-1: missing account/read with rateLimitsError or empty rateLimitsResp never fabricates not_signed_in', async () => {
    const directErr = parseCodexRateLimitsPayload({
      accountResp: null,
      rateLimitsResp: null,
      accountError: null,
      rateLimitsError: { code: -32000, message: 'Internal upstream error' },
    });
    assert.equal(directErr.ok, false);
    assert.equal(directErr.errorCode, 'query_failed');
    assert.equal(directErr.error, 'Internal upstream error');

    const directAuth = parseCodexRateLimitsPayload({
      accountResp: null,
      rateLimitsResp: null,
      accountError: null,
      rateLimitsError: { code: -32000, message: 'Authentication required' },
    });
    assert.equal(directAuth.errorCode, 'not_signed_in');

    // R3-P1-1: error objects with empty or missing message must never fall through to not_signed_in
    const directEmptyRlErr = parseCodexRateLimitsPayload({
      accountResp: null,
      rateLimitsResp: null,
      accountError: null,
      rateLimitsError: { code: -32000, message: '' },
    });
    assert.equal(directEmptyRlErr.ok, false);
    assert.equal(directEmptyRlErr.errorCode, 'query_failed');
    assert.equal(directEmptyRlErr.error, 'Failed to read OpenAI Codex usage.');

    const directMissingAccErr = parseCodexRateLimitsPayload({
      accountResp: null,
      rateLimitsResp: null,
      accountError: { code: -32000 },
      rateLimitsError: null,
    });
    assert.equal(directMissingAccErr.ok, false);
    assert.equal(directMissingAccErr.errorCode, 'query_failed');
    assert.equal(directMissingAccErr.error, 'Failed to read OpenAI Codex usage.');

    const mockCli = {
      async resolveExecutable() {
        return { executable: 'codex' };
      },
    };

    const errTimeoutRes = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 500,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
            } else if (msg.id === 3) {
              child.stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'Internal upstream error' } })}\n`,
              );
            }
          }
        });
      }),
    });
    assert.equal(errTimeoutRes.ok, false);
    assert.equal(errTimeoutRes.errorCode, 'query_failed');
    assert.equal(errTimeoutRes.error, 'Internal upstream error');

    const emptyCloseRes = await fetchCodexAccountQuota({
      cliManager: mockCli,
      timeoutMs: 3_000,
      spawnImpl: createFakeSpawn(({ child }) => {
        child.stdin.on('data', (chunk) => {
          for (const line of String(chunk).split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n`);
            } else if (msg.id === 3) {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} })}\n`);
              setImmediate(() => child.emit('close', 1));
            }
          }
        });
      }),
    });
    assert.equal(emptyCloseRes.ok, false);
    assert.equal(emptyCloseRes.errorCode, 'query_failed');

    const cache = new CodexQuotaCache(async () => errTimeoutRes, {
      initialSnapshot: {
        ok: true,
        signedIn: true,
        authMode: 'chatgpt',
        planType: 'plus',
        buckets: [{ limitId: 'codex', limitName: 'Codex', windows: [{ window: '5h', remainingPercent: 88 }] }],
        fetchedAt: new Date(Date.now() - 200_000).toISOString(),
        fetchedAtMs: Date.now() - 200_000,
      },
    });
    const after = await cache.getQuota({ forceRefresh: true });
    assert.equal(after.ok, true);
    assert.equal(after.buckets.length, 1);
    assert.equal(after.lastError, 'Internal upstream error');
  });

  it('R1-P1-8..12: UI tab sync, drag cleanup ordering, CLI detect re-sync, and backup import extra quota hooks', () => {
    const controllerSrc = readFileSync(join(process.cwd(), 'packages/ui/src/controller.js'), 'utf8');
    assert.match(controllerSrc, /if\s*\(uiState\.tab\s*&&\s*uiState\.tab\s*!==\s*"quotas"\)/u);
    assert.match(controllerSrc, /deferOrRenderForTabs\(\["quotas",\s*"routing",\s*"providers",\s*"keys",\s*"clis",\s*"colab"\]\)/u);
    assert.match(controllerSrc, /shouldSyncExtraQuotaAfterCliDetect/u);
    const routingRefreshHits = controllerSrc.match(/deferOrRenderForTabs\(\['quotas',\s*'routing',\s*'keys'\]\)/gu) || [];
    assert.equal(routingRefreshHits.length, 3);
    assert.equal((controllerSrc.match(/const relevantTabs = \['quotas', 'routing'\];/gu) || []).length, 2);

    const routingSrc = readFileSync(join(process.cwd(), 'packages/ui/src/tabs/routing.js'), 'utf8');
    const flushGuardMatches = routingSrc.match(/if\s*\(didMove\)\s*\{\s*uiState\.pendingToolResult\s*=\s*null;\s*uiState\.pendingRenderAfterDrag\s*=\s*false;\s*\}\s*cleanup\(\{\s*flush:\s*!didMove\s*\}\);/gu) || [];
    assert.equal(flushGuardMatches.length, 3);

    const backupSrc = readFileSync(join(process.cwd(), 'packages/ui/src/tabs/backup.js'), 'utf8');
    assert.match(backupSrc, /extensions\?\.syncExtraStateFromPayload\?\.\(res,\s*uiState\)/u);

    const cxExt = createCodexExtensions({ uiState: {} });
    assert.equal(cxExt.shouldSyncExtraQuotaAfterCliDetect({ codex: { installed: false } }, { codex: { installed: true } }), true);
    assert.equal(cxExt.shouldSyncExtraQuotaAfterCliDetect({ codex: { installed: true } }, { codex: { installed: true } }), false);
    const cxState = { data: { codexQuota: { ok: true, planType: 'old' } } };
    cxExt.syncExtraStateFromPayload({ config: {} }, cxState);
    assert.equal(cxState.data.codexQuota.planType, 'old');
    cxExt.syncExtraStateFromPayload({ codexQuota: null }, cxState);
    assert.equal(cxState.data.codexQuota, null);

    const dshExt = createDshExtensions({ uiState: {} });
    const dshState = { data: { dshQuota: { ok: true } } };
    dshExt.syncExtraStateFromPayload({ config: {} }, dshState);
    assert.deepEqual(dshState.data.dshQuota, { ok: true });
    dshExt.syncExtraStateFromPayload({ dshQuota: { ok: false, errorCode: 'not_signed_in' } }, dshState);
    assert.equal(dshState.data.dshQuota.errorCode, 'not_signed_in');
  });

  it('R1-P1-13: all 5 non-Codex boundary verifiers block Codex-only quota identifiers', () => {
    const suites = [
      ['agy', FORBIDDEN_AGY_PATTERNS],
      ['dsh', FORBIDDEN_DSH_PATTERNS],
      ['opencode', FORBIDDEN_OPENCODE_PATTERNS],
      ['pi', FORBIDDEN_PI_PATTERNS],
      ['hermes', FORBIDDEN_HERMES_PATTERNS],
    ];
    const samples = [
      ['codex-quota-slot', 'state.codexQuota = {}'],
      ['codex-quota-endpoint', 'call("app_refresh_codex_quota")'],
      ['codex-quota-fetcher', 'fetchCodexAccountQuota()'],
    ];
    for (const [label, rules] of suites) {
      for (const [ruleId, sample] of samples) {
        const rule = rules.find((r) => r.id === ruleId);
        assert.ok(rule, `${label} verifier missing rule ${ruleId}`);
        assert.match(sample, rule.pattern, `${label} rule ${ruleId} did not match sample`);
      }
    }
  });

  it('R1-P1-14: codex-quota DEFAULT_PLUGIN_VERSION matches plugin.json and is enforced by build.mjs', () => {
    const pluginJson = JSON.parse(readFileSync(join(process.cwd(), 'adapters/codex/manifest/plugin.json'), 'utf8'));
    assert.equal(DEFAULT_PLUGIN_VERSION, pluginJson.version);
    const buildSrc = readFileSync(join(process.cwd(), 'adapters/codex/scripts/build.mjs'), 'utf8');
    assert.match(buildSrc, /DEFAULT_PLUGIN_VERSION/u);
    assert.match(buildSrc, /codex-quota\.mjs/u);
  });
});
