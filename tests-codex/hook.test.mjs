import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isToolResponseSuccess } from '#codex/host/hook.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookScript = join(repoRoot, 'dist', 'codex', 'scripts', 'hook.mjs');
const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-cx-hook-'));
  tempDirs.push(dir);
  return dir;
}

function runHook(payload, env = {}) {
  return new Promise((res, rej) => {
    const child = execFile(
      process.execPath,
      [hookScript],
      {
        env: {
          ...process.env,
          MODEL_SCHEDULER_DEPTH: '0',
          MODEL_SCHEDULER_DISABLE_HOOKS: '0',
          ...env,
        },
      },
      (err, stdout, stderr) => {
        if (err) return rej(new Error(stderr || err.message));
        const trimmed = stdout.trim();
        res(trimmed ? JSON.parse(trimmed) : null);
      },
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Codex bundled lifecycle hook script', () => {
  it('handles SessionStart, UserPromptSubmit opt-out, PreToolUse gate, PostToolUse unlock, and nested no-op', async () => {
    const dataDir = await makeTempDir();
    const env = { PLUGIN_DATA: dataDir };
    await writeFile(
      join(dataDir, 'config.json'),
      JSON.stringify({
        triggerMode: 'global',
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true }],
        providers: {
          codex: { id: 'codex', name: 'Codex', kind: 'subscription', cli: 'codex', enabled: true, defaultModel: '' },
        },
        routing: {
          implement: [{ id: 'impl-1', providerId: 'codex', model: '', enabled: true, runner: 'auto' }],
        },
        colabPresets: [],
      }),
      'utf8',
    );

    // 1. SessionStart emits Global Mode context
    const start = await runHook({ hook_event_name: 'SessionStart', session_id: 's1' }, env);
    assert.equal(start?.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(start.hookSpecificOutput.additionalContext.includes('Global Mode Active'));

    // 2. PreToolUse denies source edit in global mode
    const deny = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        tool_name: 'apply_patch',
        tool_input: { command: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' },
      },
      env,
    );
    assert.equal(deny?.hookSpecificOutput?.permissionDecision, 'deny');

    // 3. Pure prose markdown edit allowed
    const docAllow = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        tool_name: 'apply_patch',
        tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** End Patch' },
      },
      env,
    );
    assert.equal(docAllow, null);

    // 4. Nested depth is always no-op
    const nested = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        tool_name: 'apply_patch',
        tool_input: { command: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' },
      },
      { ...env, MODEL_SCHEDULER_DEPTH: '1' },
    );
    assert.equal(nested, null);

    // 5. PostToolUse unlocks edits for session s1
    await runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 's1',
        tool_name: 'mcp__model-scheduler__run_code_implement',
        tool_response: {
          isError: false,
          content: [{ type: 'text', text: '[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r-s1\n\nDone' }],
        },
      },
      env,
    );
    const unlocked = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's1',
        tool_name: 'Write',
        tool_input: { file_path: 'src/app.js' },
      },
      env,
    );
    assert.equal(unlocked, null);

    // 6. UserPromptSubmit opt-out unlocks session s2
    await runHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 's2',
        prompt: '不用 model scheduler，直接改',
      },
      env,
    );
    const optOutAllow = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's2',
        tool_name: 'Edit',
        tool_input: { path: 'src/main.js' },
      },
      env,
    );
    assert.equal(optOutAllow, null);

    // 7. *** Move to:, raw string tool_input, and dangling .md -> ../src/app.js symlink stay denied
    const moveDeny = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's3',
        tool_name: 'apply_patch',
        tool_input: '*** Begin Patch\n*** Update File: README.md\n*** Move to: src/evil.js\n*** End Patch',
      },
      env,
    );
    assert.equal(moveDeny?.hookSpecificOutput?.permissionDecision, 'deny');

    const wsDir = await makeTempDir();
    await symlink('../src/app.js', join(wsDir, 'dangling.md'));
    const symDeny = await runHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 's3',
        cwd: wsDir,
        tool_name: 'Write',
        tool_input: { file_path: 'dangling.md' },
      },
      env,
    );
    assert.equal(symDeny?.hookSpecificOutput?.permissionDecision, 'deny');

    // 8. Detached/failed prose WITHOUT structuredContent must NOT unlock; structured poll unlocks
    assert.equal(
      isToolResponseSuccess({
        isError: false,
        content: [{ type: 'text', text: 'Run `r1` is still running (stage=implement, mode=serial). Call `poll_scheduler_run({ runId: "r1" })` to continue waiting.' }],
      }),
      false,
    );
    assert.equal(isToolResponseSuccess('Run r1 failed: timeout'), false);
    assert.equal(
      isToolResponseSuccess({
        content: [{ type: 'text', text: 'Another task (r0, stage=implement) is already running; concurrent Stage 3 runs are rejected while serial mode is active.' }],
      }),
      false,
    );
    assert.equal(isToolResponseSuccess('Reached max concurrent implement runs (2: r1, r2).'), false);
    assert.equal(isToolResponseSuccess('Parallel Stage 3 runs cannot overlap nested workspace roots (r1).'), false);
    assert.equal(isToolResponseSuccess('Concurrent Stage 3 runs in the same workspace are not allowed.'), false);
    assert.equal(isToolResponseSuccess('Recursive scheduling blocked (MODEL_SCHEDULER_DEPTH=1).'), false);
    assert.equal(
      isToolResponseSuccess(
        { isError: false, content: [{ type: 'text', text: 'Done' }], structuredContent: { ok: true, stage: 'implement', status: 'succeeded' } },
        { isPoll: true },
      ),
      true,
    );
    await runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 's3',
        tool_name: 'mcp__model-scheduler__run_code_implement',
        tool_response: {
          isError: false,
          content: [{ type: 'text', text: 'Run `r1` is still running (stage=implement, mode=serial).' }],
        },
      },
      env,
    );
    const stillLocked = await runHook(
      { hook_event_name: 'PreToolUse', session_id: 's3', tool_name: 'Write', tool_input: { file_path: 'src/app.js' } },
      env,
    );
    assert.equal(stillLocked?.hookSpecificOutput?.permissionDecision, 'deny');

    await runHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 's3',
        tool_name: 'mcp__model-scheduler__poll_scheduler_run',
        tool_response: {
          isError: false,
          content: [{ type: 'text', text: 'Done' }],
          structuredContent: { ok: true, stage: 'implement', status: 'succeeded' },
        },
      },
      env,
    );
    const pollUnlocked = await runHook(
      { hook_event_name: 'PreToolUse', session_id: 's3', tool_name: 'Write', tool_input: { file_path: 'src/app.js' } },
      env,
    );
    assert.equal(pollUnlocked, null);
  });
});
