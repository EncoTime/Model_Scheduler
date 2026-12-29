import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { handleCodexHookEvent, isToolResponseSuccess } from '#codex/host/hook.mjs';
import { verifyCodexBoundary } from '#compliance/verify-codex-boundary.mjs';
import { createHookController } from '#dsh/host/hooks.mjs';
import { detectUserOptOut, isProseDocPath } from '#core/triggers-core.mjs';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';
import { createPiExtension } from '#pi/host/extension.mjs';

const STAGE3_OK_TEXT = '[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r1 mode=serial durationMs=120\n\nDone';

describe('Round-2 shared core, Codex/OpenCode hooks, and boundary regressions', () => {
  it('R2-P1-7: Codex & OpenCode unlock on Stage 3 succeeded header even when host attaches empty/telemetry metadata', () => {
    assert.equal(
      isToolResponseSuccess({ isError: false, structuredContent: {}, content: [{ type: 'text', text: STAGE3_OK_TEXT }] }),
      true,
    );
    assert.equal(
      isToolResponseSuccess({ ok: true, content: [{ type: 'text', text: STAGE3_OK_TEXT }] }),
      true,
    );
    assert.equal(
      isToolResponseSuccess({ ok: true, content: [{ type: 'text', text: 'Done' }] }),
      false,
    );
    assert.equal(
      isToolResponseSuccess({ structuredContent: { status: 'running' }, content: [{ type: 'text', text: STAGE3_OK_TEXT }] }),
      false,
    );

    const svc = {
      isNested: false,
      store: {
        config: {
          triggerMode: 'global',
          triggers: [],
          providers: { p1: { id: 'p1', enabled: true, kind: 'payg', cli: 'codex', defaultModel: 'gpt-5' } },
          routing: { implement: [{ id: 'i1', providerId: 'p1', model: 'gpt-5', enabled: true, runner: 'codex' }] },
        },
      },
    };
    const oc = createOpencodeHookController(svc, { defaultCwd: '/ws' });
    oc.onPrompt({ sessionID: 's1', prompt: { text: 'Edit src/app.js' } });
    oc.onToolExecuteAfter({
      tool: 'model_scheduler_run_code_implement',
      status: 'completed',
      sessionID: 's1',
      result: { content: STAGE3_OK_TEXT, meta: {} },
    });
    const ev1 = { action: 'write', sessionID: 's1', cwd: '/ws', resources: ['/ws/src/app.js'] };
    oc.onPermissionEvaluate(ev1);
    assert.equal(ev1.effect, undefined);

    // No Stage 3 header with `{ ok: true }` still fails closed
    oc.onPrompt({ sessionID: 's2', prompt: { text: 'Edit src/app.js' } });
    oc.onToolExecuteAfter({
      tool: 'model_scheduler_run_code_implement',
      status: 'completed',
      sessionID: 's2',
      result: { content: 'Done', meta: { ok: true } },
    });
    const ev2 = { action: 'write', sessionID: 's2', cwd: '/ws', resources: ['/ws/src/app.js'] };
    oc.onPermissionEvaluate(ev2);
    assert.equal(ev2.effect, 'deny');
  });

  it('R2-P1-11: verify-codex-boundary catches symlinks, stray files, and app_* drift inside marketplaceDir', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ms-cx-r2-mkt-'));
    try {
      await cp(join(process.cwd(), 'dist', 'codex-marketplace'), tmp, { recursive: true });
      await writeFile(join(tmp, '.agents', 'evil.js'), 'const leak = "JetboxWriteState";\n', 'utf8');
      await symlink('/etc/hosts', join(tmp, 'root-link'));
      await writeFile(
        join(tmp, 'plugins', 'model-scheduler', 'server', 'index.mjs'),
        `${await readFile(join(tmp, 'plugins', 'model-scheduler', 'server', 'index.mjs'), 'utf8')}\nsrv.registerTool('app_secret_admin', {});\n`,
        'utf8',
      );
      await assert.rejects(
        () => verifyCodexBoundary({ distCodexDir: join(process.cwd(), 'dist', 'codex'), marketplaceDir: tmp }),
        (err) => {
          const msg = String(err?.message || '');
          return (
            msg.includes('evil.js') &&
            msg.includes('root-link') &&
            msg.includes('app_*')
          );
        },
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('P2-1: detectUserOptOut handles smart quotes with apostrophes and coordinated EN/ZH negations', () => {
    assert.equal(detectUserOptOut("Fix bug with \u2018don't use ms\u2019 using Model Scheduler"), false);
    assert.equal(detectUserOptOut('Fix bug with \u2018don\u2019t use ms\u2019 using Model Scheduler'), false);
    assert.equal(detectUserOptOut("Fix bug with \u2018it's skip ms\u2019 using Model Scheduler"), false);
    assert.equal(detectUserOptOut("We shouldn't skip Model Scheduler"), false);
    assert.equal(detectUserOptOut('Make sure not to skip ms'), false);
    assert.equal(detectUserOptOut("Don't disable or skip ms"), false);
    assert.equal(detectUserOptOut('请不要跳过或禁用 Model Scheduler'), false);
    assert.equal(detectUserOptOut("don't skip ms, actually skip ms"), true);
    assert.equal(detectUserOptOut('不使用插件'), true);
    assert.equal(detectUserOptOut('don\u2019t use ms'), true);
  });

  it('P2-1: pack-all GNU binary-mode SHA256SUMS regex strips leading * cleanly', () => {
    const line = `${'a'.repeat(64)} *hermes-model-scheduler-3.3.1.zip`;
    const m = /^[0-9a-f]{64}\s+\*?(.+)$/iu.exec(line.trim());
    assert.equal(m?.[1]?.trim(), 'hermes-model-scheduler-3.3.1.zip');
  });

  it('R3-P1-1: isProseDocPath resolves symlinks left-to-right before `..`, blocking sublink/../README.md across Codex/OpenCode/Pi/DSH', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ms-core-r3-sym-'));
    const wsDir = join(base, 'ws');
    const dataDir = join(base, 'data');
    const chainDir = join(base, 'chain');
    await mkdir(join(wsDir, 'src'), { recursive: true });
    await mkdir(join(wsDir, 'a', 'b'), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(chainDir, { recursive: true });
    await writeFile(join(wsDir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');
    await writeFile(join(wsDir, 'README.md'), '# hello\n', 'utf8');
    await symlink(join(wsDir, 'a', 'b'), join(wsDir, 'sublink'));
    await symlink('../src/app.js', join(wsDir, 'a', 'README.md'));
    await symlink(join(wsDir, 'src', 'app.js'), join(chainDir, 's0'));
    for (let i = 1; i <= 41; i++) {
      await symlink(`s${i - 1}`, join(chainDir, `s${i}`));
    }

    const config = {
      triggerMode: 'global',
      triggers: [],
      providers: { p1: { id: 'p1', enabled: true, kind: 'payg', cli: 'codex', defaultModel: 'gpt-5' } },
      routing: { implement: [{ id: 'i1', providerId: 'p1', model: 'gpt-5', enabled: true, runner: 'codex' }] },
    };
    await writeFile(join(dataDir, 'config.json'), JSON.stringify(config), 'utf8');

    try {
      // Direct helper checks
      assert.equal(isProseDocPath('sublink/../README.md', wsDir), false);
      assert.equal(isProseDocPath('README.md', wsDir), true);
      assert.equal(isProseDocPath(join(chainDir, 's41'), wsDir), false);

      // Codex Global Mode hook blocks sublink/../README.md
      const cxRes = await handleCodexHookEvent(
        {
          hook_event_name: 'PreToolUse',
          session_id: 's-r3',
          cwd: wsDir,
          tool_name: 'Write',
          tool_input: { file_path: 'sublink/../README.md' },
        },
        { env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_DISABLE_HOOKS: '0', MODEL_SCHEDULER_DATA_DIR: dataDir } },
      );
      assert.equal(cxRes?.hookSpecificOutput?.permissionDecision, 'deny');

      // OpenCode Global Mode hook blocks sublink/../README.md
      const svc = { isNested: false, store: { config } };
      const oc = createOpencodeHookController(svc, { defaultCwd: wsDir });
      oc.onPrompt({ sessionID: 's-r3', prompt: { text: 'Edit doc' } });
      const ocEv = { action: 'write', sessionID: 's-r3', cwd: wsDir, resources: ['sublink/../README.md'] };
      oc.onPermissionEvaluate(ocEv);
      assert.equal(ocEv.effect, 'deny');

      // DSH Global Mode hook blocks sublink/../README.md and allows plain README.md
      const dsh = createHookController({}, svc);
      dsh.onPreStep({ agent: { session: { id: 's-r3' } }, turn: 1, messages: [{ role: 'user', content: 'Edit doc' }] });
      const dshRes = dsh.evaluatePreExecute({
        agent: { session: { id: 's-r3' }, cwd: wsDir },
        name: 'write_file',
        arguments: { file_path: 'sublink/../README.md' },
      });
      assert.equal(dshRes?.kind, 'deny');
      const dshAllow = dsh.evaluatePreExecute({
        agent: { session: { id: 's-r3' }, cwd: wsDir },
        name: 'write_file',
        arguments: { file_path: 'README.md' },
      });
      assert.equal(dshAllow?.kind, 'allow');

      // Pi Global Mode tool_call blocks sublink/../README.md
      const handlers = new Map();
      const fakePi = {
        on(name, fn) { handlers.set(name, fn); },
        registerTool() {},
        registerCommand() {},
        registerShortcut() {},
      };
      const ext = createPiExtension({
        env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_DISABLE_HOOKS: '0', MODEL_SCHEDULER_DATA_DIR: dataDir },
        service: {
          isNested: false,
          store: { config },
          init: async () => {},
          reloadAndSync: async () => {},
          shutdown: async () => {},
        },
      });
      ext(fakePi);
      const piRes = await handlers.get('tool_call')(
        { toolName: 'write', input: { path: 'sublink/../README.md' } },
        { cwd: wsDir },
      );
      assert.equal(piRes?.block, true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
