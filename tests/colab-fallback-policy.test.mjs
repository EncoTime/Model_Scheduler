import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SchedulerStore } from '#agy/store.mjs';
import { runColabCreateCli } from '#core/colab-create-cli.mjs';
import {
  COLAB_FALLBACK_HARD_MAX_TOTAL_REQUESTS,
  MAX_COLAB_FALLBACK_ATTEMPTS,
  MIN_COLAB_RETRY_INTERVAL_SEC,
  classifyColabCreateFailure,
  computeColabRetryDelayMs,
  createColabRuntime,
  createDefaultColabFallbackPolicy,
  extractColabRetryAfterMs,
  normalizeColabFallbackPolicy,
  validateColabFallbackPolicy,
} from '#core/colab-ops.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_SCRIPT = join(rootDir, 'plugin', 'scripts', 'trigger-hook.mjs');

function makeFakeCliManager(handler) {
  let seq = 0;
  return {
    async resolveExecutable() {
      return { executable: process.execPath };
    },
    get calls() {
      return seq;
    },
    // Helper: create a tiny inline node script that returns controlled stdout/stderr/exitCode
    _handler(args) {
      seq += 1;
      return handler(args, seq);
    },
  };
}

async function withFakeColabScript(scriptSource, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'ms-fake-colab-'));
  const scriptPath = join(dir, 'fake-colab.mjs');
  await writeFile(scriptPath, scriptSource, 'utf8');
  const cliManager = {
    async resolveExecutable() {
      return { executable: scriptPath };
    },
  };
  // Write a tiny executable wrapper for runChildProcess on POSIX
  const shPath = join(dir, 'colab');
  await writeFile(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  const shCli = {
    async resolveExecutable() {
      return { executable: shPath };
    },
  };
  try {
    await fn(dir, shCli, cliManager);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('fallbackPolicy defaults, validation, normalization, Retry-After, and exponential backoff floor', () => {
  assert.deepEqual(createDefaultColabFallbackPolicy(), {
    mode: 'attempts',
    maxAttempts: 1,
    maxDurationSec: 60,
    retryIntervalSec: 15,
  });

  // Bounds validation
  assert.doesNotThrow(() =>
    validateColabFallbackPolicy({ mode: 'any', maxAttempts: 5, maxDurationSec: 300, retryIntervalSec: 60 }),
  );
  assert.throws(() => validateColabFallbackPolicy({ mode: 'invalid' }), /mode/u);
  assert.throws(() => validateColabFallbackPolicy({ maxAttempts: 6 }), /maxAttempts/u);
  assert.throws(() => validateColabFallbackPolicy({ maxAttempts: 0 }), /maxAttempts/u);
  assert.throws(() => validateColabFallbackPolicy({ maxDurationSec: 10 }), /maxDurationSec/u);
  assert.throws(() => validateColabFallbackPolicy({ retryIntervalSec: 5 }), /retryIntervalSec/u);
  assert.throws(() => validateColabFallbackPolicy({ extra: true }), /Unknown/u);

  // Normalization clamps aggressively
  assert.deepEqual(
    normalizeColabFallbackPolicy({ mode: 'all', maxAttempts: 99, maxDurationSec: 5, retryIntervalSec: 1 }),
    { mode: 'all', maxAttempts: 5, maxDurationSec: 15, retryIntervalSec: 15 },
  );

  // Retry-After extraction & backoff hard floor (>= 15s)
  assert.equal(extractColabRetryAfterMs('HTTP 503 Retry-After: 45'), 45_000);
  assert.equal(extractColabRetryAfterMs('retryDelay: "3s"'), 15_000);
  assert.equal(extractColabRetryAfterMs('no header'), 0);

  const d1 = computeColabRetryDelayMs(15, 1, null, { randomFn: () => 0 });
  assert.ok(d1 >= MIN_COLAB_RETRY_INTERVAL_SEC * 1000, `Expected >=15s floor, got ${d1}`);
  const d2 = computeColabRetryDelayMs(15, 2, null, { randomFn: () => 0.5 });
  assert.equal(d2, 22_500);
  const d3 = computeColabRetryDelayMs(15, 1, { stderr: 'Retry-After: 50' }, { randomFn: () => 0.5 });
  assert.equal(d3, 50_000);
});

test('classifyColabCreateFailure enforces hard-stop vs entitlement step-down vs capacity retry', () => {
  assert.equal(classifyColabCreateFailure({ ok: false, timedOut: true, errorCode: 'timeout' }), 'hard_stop');
  assert.equal(classifyColabCreateFailure({ ok: false, aborted: true, errorCode: 'aborted' }), 'hard_stop');
  assert.equal(classifyColabCreateFailure({ ok: false, errorCode: 'auth_failed' }), 'hard_stop');
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'This account has been blocked due to suspected abusive activity' }),
    'hard_stop',
  );
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'ReadTimeout: Read timed out.' }),
    'hard_stop',
  );
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'TooManyAssignmentsError: too many active sessions' }),
    'hard_stop',
  );
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'Insufficient compute units remaining' }),
    'hard_stop',
  );
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'no quota or entitlement for this accelerator' }),
    'entitlement_refused',
  );
  assert.equal(
    classifyColabCreateFailure({ ok: false, stderr: 'Allocation refused: 503 Service Unavailable' }),
    'capacity_unavailable',
  );
  assert.equal(classifyColabCreateFailure({ ok: false, stderr: 'weird unknown error' }), 'other_error');
});

test('createColabRuntime enforces attempts/duration/any/all modes, hard caps, Option A last-tier, and hard-stops', async () => {
  // Script reads sequence counter from state file and returns planned outcomes
  const script = `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { join, dirname } from 'node:path';
    const stateFile = join(dirname(process.argv[1]), 'state.json');
    const cfg = JSON.parse(readFileSync(stateFile, 'utf8'));
    const idx = cfg.idx || 0;
    const step = cfg.steps[idx] || { code: 1, stderr: 'Allocation refused: 503 Service Unavailable' };
    cfg.idx = idx + 1;
    cfg.calls = cfg.calls || [];
    cfg.calls.push(process.argv.slice(2));
    writeFileSync(stateFile, JSON.stringify(cfg));
    if (step.stdout) process.stdout.write(step.stdout);
    if (step.stderr) process.stderr.write(step.stderr);
    process.exit(step.code || 0);
  `;

  await withFakeColabScript(script, async (dir, cli) => {
    const stateFile = join(dir, 'state.json');
    const setSteps = (steps) => writeFile(stateFile, JSON.stringify({ idx: 0, calls: [], steps }));

    // 1. `attempts` mode: H100 fails 2x capacity -> steps down to A100 -> succeeds
    await setSteps([
      { code: 1, stderr: 'Allocation refused: 503 Service Unavailable' },
      { code: 1, stderr: 'Allocation refused: 503 Service Unavailable' },
      { code: 0, stdout: 'Created A100' },
    ]);
    const sleeps1 = [];
    let clock1 = 0;
    const r1 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'A100', highMem: false }],
      fallbackPolicy: { mode: 'attempts', maxAttempts: 2, maxDurationSec: 120, retryIntervalSec: 15 },
      _nowFn: () => clock1,
      _randomFn: () => 0.5,
      _sleepFn: async (ms) => {
        sleeps1.push(ms);
        clock1 += ms;
        return true;
      },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.selectedAccelerator, 'A100');
    assert.equal(r1.fellBack, true);
    assert.equal(r1.totalRequests, 3);
    assert.equal(sleeps1[0], 15_000); // same-tier retry >= 15s
    assert.equal(sleeps1[1], 4_000);  // polite step-down 3-5s (r=0.5)

    // 2. `all` mode: maxAttempts=2, maxDurationSec=300 never exceeds hard cap of 5 attempts/tier
    await setSteps(Array.from({ length: 10 }, () => ({ code: 1, stderr: 'RESOURCE_EXHAUSTED' })));
    let clock2 = 0;
    const r2 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'CPU', highMem: false }],
      fallbackPolicy: { mode: 'all', maxAttempts: 2, maxDurationSec: 300, retryIntervalSec: 15 },
      _nowFn: () => clock2,
      _randomFn: () => 0.5,
      _sleepFn: async (ms) => {
        clock2 += ms;
        return true;
      },
    });
    assert.equal(r2.ok, false);
    const h100Attempts = r2.attempts.filter((a) => a.accelerator === 'H100').length;
    const cpuAttempts = r2.attempts.filter((a) => a.accelerator === 'CPU').length;
    assert.equal(h100Attempts, MAX_COLAB_FALLBACK_ATTEMPTS); // hard cap 5!
    assert.equal(cpuAttempts, 1); // Option A: last CPU tier only tries once!

    // 3. `duration` mode avoids sleeping past maxDurationSec
    await setSteps([
      { code: 1, stderr: 'Allocation refused: 503 Service Unavailable' },
      { code: 0, stdout: 'Created T4' },
    ]);
    let clock3 = 0;
    const sleeps3 = [];
    const r3 = await createColabRuntime(cli, {
      accelerator: 'A100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'T4', highMem: false }],
      fallbackPolicy: { mode: 'duration', maxAttempts: 5, maxDurationSec: 15, retryIntervalSec: 20 },
      _nowFn: () => clock3,
      _randomFn: () => 0.5,
      _sleepFn: async (ms) => {
        sleeps3.push(ms);
        clock3 += ms;
        return true;
      },
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.selectedAccelerator, 'T4');
    assert.equal(r3.attempts.filter((a) => a.accelerator === 'A100').length, 1);
    assert.deepEqual(sleeps3, [4_000]); // skipped 20s sleep because 0 + 20 > 15s

    // 4. Hard-stop on ReadTimeout / abuse / TooManyAssignments -> 1 attempt only, ZERO retries/fallbacks
    await setSteps([
      { code: 1, stderr: 'ReadTimeout: Read timed out.' },
      { code: 0, stdout: 'Should never run' },
    ]);
    const r4 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'T4', highMem: false }],
      fallbackPolicy: { mode: 'any', maxAttempts: 3, maxDurationSec: 120, retryIntervalSec: 15 },
      _sleepFn: async () => {
        throw new Error('must not sleep on hard_stop');
      },
    });
    assert.equal(r4.ok, false);
    assert.equal(r4.totalRequests, 1);

    // 5. Entitlement refusal skips retries on H100 and politely steps down to A100
    await setSteps([
      { code: 1, stderr: 'no quota or entitlement for this accelerator' },
      { code: 0, stdout: 'Created A100' },
    ]);
    const sleeps5 = [];
    const r5 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'A100', highMem: false }],
      fallbackPolicy: { mode: 'attempts', maxAttempts: 4, maxDurationSec: 120, retryIntervalSec: 15 },
      _randomFn: () => 0.5,
      _sleepFn: async (ms) => {
        sleeps5.push(ms);
        return true;
      },
    });
    assert.equal(r5.ok, true);
    assert.equal(r5.selectedAccelerator, 'A100');
    assert.equal(r5.attempts.length, 2);
    assert.deepEqual(sleeps5, [4_000]);

    // 6. Total request hard cap (<= 12) across a long GPU chain
    await setSteps(Array.from({ length: 20 }, () => ({ code: 1, stderr: 'RESOURCE_EXHAUSTED' })));
    let clock6 = 0;
    const r6 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [
        { accelerator: 'A100', highMem: false },
        { accelerator: 'L4', highMem: false },
        { accelerator: 'T4', highMem: false },
      ],
      fallbackPolicy: { mode: 'attempts', maxAttempts: 5, maxDurationSec: 300, retryIntervalSec: 15 },
      _nowFn: () => clock6,
      _randomFn: () => 0.5,
      _sleepFn: async (ms) => {
        clock6 += ms;
        return true;
      },
    });
    assert.equal(r6.ok, false);
    assert.equal(r6.cappedByCompliance, true);
    assert.ok(r6.totalRequests <= COLAB_FALLBACK_HARD_MAX_TOTAL_REQUESTS);

    // 7. AbortSignal cancels cleanly during wait sleep
    const ac = new AbortController();
    await setSteps([{ code: 1, stderr: 'RESOURCE_EXHAUSTED' }]);
    const r7 = await createColabRuntime(cli, {
      accelerator: 'H100',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'T4', highMem: false }],
      fallbackPolicy: { mode: 'attempts', maxAttempts: 3, maxDurationSec: 120, retryIntervalSec: 15 },
      signal: ac.signal,
      _sleepFn: async () => {
        ac.abort();
        return false;
      },
    });
    assert.equal(r7.ok, false);
    assert.equal(r7.errorCode, 'aborted');
  });
});

test('store persists fallbackPolicy, runColabCreateCli reuses sessions, and trigger-hook points to script', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-fp-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.updateColabMonitor({
      enabled: true,
      presets: [
        {
          id: 'vid-flagship',
          name: 'Video Flagship',
          enabled: true,
          keywords: ['use flagship video'],
          accelerator: 'H100',
          highMem: false,
          autoFallback: true,
          fallbackChain: [{ accelerator: 'A100', highMem: true }],
          fallbackPolicy: { mode: 'any', maxAttempts: 3, maxDurationSec: 90, retryIntervalSec: 15 },
          lifecycle: 'persistent',
          sessionName: 'vid-sess',
          outputMode: 'drive_resumable',
        },
      ],
    });
    assert.deepEqual(store.config.colabMonitor.presets[0].fallbackPolicy, {
      mode: 'any',
      maxAttempts: 3,
      maxDurationSec: 90,
      retryIntervalSec: 15,
    });

    // Reject out-of-range fallbackPolicy on import
    const bad = store.exportColabPresets();
    bad.presets[0].fallbackPolicy = { mode: 'attempts', maxAttempts: 99, maxDurationSec: 60, retryIntervalSec: 15 };
    await assert.rejects(() => store.importColabPresets(JSON.stringify(bad)), /maxAttempts/u);

    // runColabCreateCli reuses matching active persistent session without calling create
    let createCalled = false;
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = '';
    process.stdout.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    try {
      await runColabCreateCli({
        argv: ['--data-dir', dir, '--preset', 'vid-flagship'],
        _listSessionsFn: async () => ({
          ok: true,
          sessions: [{ name: 'vid-sess', hardware: 'H100', isOrphan: false }],
        }),
        _createRuntimeFn: async () => {
          createCalled = true;
          return { ok: true };
        },
      });
    } finally {
      process.stdout.write = origWrite;
    }
    assert.equal(createCalled, false);
    const cliOut = JSON.parse(captured.trim());
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.reusedExisting, true);
    assert.equal(cliOut.session, 'vid-sess');

    // trigger-hook emits policy summary & colab-create-runtime.mjs guidance
    const hookOut = execFileSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({ hookEventName: 'SessionStart' }),
      env: {
        ...process.env,
        PLUGIN_DATA: dir,
        MODEL_SCHEDULER_DEPTH: '0',
        MODEL_SCHEDULER_DISABLE_HOOKS: '0',
        MODEL_SCHEDULER_NO_SKILL_SYNC: '1',
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    const parsed = JSON.parse(hookOut.trim() || '{}');
    const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg.includes('colab-create-runtime.mjs'));
    assert.ok(msg.includes('--preset <id>'));
    assert.ok(msg.includes('policy=any(maxAttempts=3,maxDurationSec=90,retryIntervalSec=15)'));
    assert.ok(msg.includes('id="vid-flagship"'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
