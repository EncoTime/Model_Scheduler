import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHermesBridgeHandler, extractPatchTargets } from '#hermes/host/bridge.mjs';
import { SchedulerStore } from '#hermes/store.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distHermesDir = join(repoRoot, 'dist', 'hermes');

describe('Hermes bridge & Python hermes_sdk E2E', () => {
  it('extracts file targets from path, file_path, and V4A patch headers', () => {
    assert.deepEqual(extractPatchTargets({ path: 'src/a.js' }), ['src/a.js']);
    assert.deepEqual(
      extractPatchTargets({
        patch: '*** Begin Patch\n*** Update File: src/app.js\n*** Move to: src/main.js\n*** Add File: src/new.ts\n*** End Patch',
      }),
      ['src/app.js', 'src/main.js', 'src/new.ts'],
    );
  });

  it('enforces global-mode write blocking, prose exemptions, opt-out, depth guard, and fail-closed Stage 3 unlock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-bridge-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'ms-hermes-ws-'));
    let openedUrls = [];
    const bridge = createHermesBridgeHandler({
      pluginRoot: distHermesDir,
      env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_DISABLE_HOOKS: '0' },
      openBrowserImpl: (url) => {
        openedUrls.push(url);
        return true;
      },
    });
    try {
      const store = new SchedulerStore(dir);
      await store.init();
      const ds = await store.addProvider({ templateId: 'deepseek', name: 'DeepSeek' });
      await store.addKey(ds.id, { label: 'Primary', secret: 'sk-bridge-test-123456' });
      await store.updateProvider(ds.id, { fetchedModels: ['deepseek-chat'], selectedModels: ['deepseek-chat'] });
      await store.updateRouting({
        plan: [{ id: 'p1', providerId: ds.id, model: 'deepseek-chat', enabled: true, runner: 'auto' }],
        implement: [{ id: 'i1', providerId: ds.id, model: 'deepseek-chat', enabled: true, runner: 'auto' }],
      });
      await store.updateTriggerMode('global');

      // Console open does NOT open browser on gateway/cron
      const gwConsole = await bridge.handle('tool.open_scheduler_console', {
        dataDir: dir,
        interactive: true,
        surface: 'gateway',
        args: { openBrowser: true },
      });
      assert.equal(gwConsole.data.opened, false);
      assert.equal(openedUrls.length, 0);

      const cliConsole = await bridge.handle('command.ms', {
        dataDir: dir,
        rawArgs: 'console',
        interactive: true,
        surface: 'cli',
      });
      assert.equal(cliConsole.opened, true);
      assert.equal(openedUrls.length, 1);

      // turn_before_start injects Global Mode guidance
      const turnRes = await bridge.handle('hook.turn_before_start', {
        dataDir: dir,
        sessionId: 'sess-1',
        userMessage: 'Implement login validation',
      });
      assert.match(turnRes.context || '', /Global Mode Active/u);

      // Workspace source edit blocked for write_file and V4A patch
      const blockedWrite = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'write_file',
        cwd: wsDir,
        args: { path: join(wsDir, 'src', 'index.js'), content: 'export {}' },
      });
      assert.match(blockedWrite.block || '', /run_detail_plan/u);

      const blockedPatch = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'patch',
        cwd: wsDir,
        args: { patch: '*** Begin Patch\n*** Update File: src/app.js\n*** End Patch' },
      });
      assert.match(blockedPatch.block || '', /run_code_implement/u);

      // Prose doc and outside-workspace path allowed
      const allowedDoc = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'write_file',
        cwd: wsDir,
        args: { path: join(wsDir, 'README.md'), content: '# hi' },
      });
      assert.equal(allowedDoc.block, null);

      const allowedOutside = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'write_file',
        cwd: wsDir,
        args: { path: join(dir, 'outside.js'), content: '// outside' },
      });
      assert.equal(allowedOutside.block, null);

      // Non-Stage-3 or failed result stays locked
      const noUnlock = await bridge.handle('hook.tool_finished', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'poll_scheduler_run',
        result: '[Model Scheduler Stage 2 Detail Plan] status=succeeded',
      });
      assert.equal(noUnlock.unlocked, false);

      // Stage 3 succeeded unlocks direct edits for rest of turn
      const unlocked = await bridge.handle('hook.tool_finished', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'run_code_implement',
        result: '[Model Scheduler Stage 3 Implementation] runId=r1 status=succeeded',
      });
      assert.equal(unlocked.unlocked, true);

      const afterUnlock = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-1',
        toolName: 'write_file',
        cwd: wsDir,
        args: { path: join(wsDir, 'src', 'index.js'), content: 'export {}' },
      });
      assert.equal(afterUnlock.block, null);

      // Opt-out bypasses both injection and blocking
      const optTurn = await bridge.handle('hook.turn_before_start', {
        dataDir: dir,
        sessionId: 'sess-2',
        userMessage: '不用 ms 直接修改 src/index.js',
      });
      assert.equal(optTurn.context, null);
      const optWrite = await bridge.handle('hook.tool_before_call', {
        dataDir: dir,
        sessionId: 'sess-2',
        toolName: 'write_file',
        cwd: wsDir,
        args: { path: join(wsDir, 'src', 'index.js'), content: 'export {}' },
      });
      assert.equal(optWrite.block, null);
    } finally {
      await bridge.shutdown();
      await rm(dir, { recursive: true, force: true });
      await rm(wsDir, { recursive: true, force: true });
    }
  });

  it('loads built dist/hermes/__init__.py via real python3 + hermes_sdk shim and runs end-to-end stdio RPC', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ms-hermes-py-e2e-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'ms-hermes-py-ws-'));
    const harnessPath = join(dataDir, 'run_hermes_e2e.py');
    const pyScript = `
import importlib.util, json, os, sys, types
from pathlib import Path

dist_dir = Path(sys.argv[1]).resolve()
data_dir = Path(sys.argv[2]).resolve()
ws_dir = Path(sys.argv[3]).resolve()

# Minimal faithful hermes_sdk shim matching NousResearch/hermes-agent v1.1+
sdk = types.ModuleType("hermes_sdk")
hooks_mod = types.ModuleType("hermes_sdk.hooks")

class ToolError(Exception):
    def __init__(self, message, details=None):
        super().__init__(message)
        self.message = message
        self.details = details or {}

class _HookTarget:
    def __init__(self, name):
        self.name = name

class _HookNs:
    def __init__(self, **kw):
        for k, v in kw.items():
            setattr(self, k, v)

class AddContext:
    def __init__(self, text):
        self.text = text

class ToolBlock:
    def __init__(self, message):
        self.message = message

class TurnInput: pass
class ToolProposed: pass
class ToolFinished: pass

class Plugin:
    def __init__(self):
        self.tools = {}
        self.commands = {}
        self.hooks = {}
        self.skills = []
        self.setup_fn = None
    def skill(self, name, path, description=""):
        self.skills.append((name, path, description))
    def setup(self, fn):
        self.setup_fn = fn
        return fn
    def tool(self, fn=None, **kw):
        def deco(f):
            self.tools[f.__name__] = f
            return f
        return deco(fn) if fn else deco
    def command(self, name, description="", **kw):
        def deco(f):
            self.commands[name] = f
            return f
        return deco
    def on(self, target, **kw):
        def deco(f):
            self.hooks[target.name] = f
            return f
        return deco

sdk.Plugin = Plugin
sdk.ToolError = ToolError
sdk.ToolCall = object
sdk.CommandContext = object
sdk.HookContext = object
sdk.SetupContext = object
sdk.turn = _HookNs(before_start=_HookTarget("pre_llm_call"))
sdk.tool = _HookNs(before_call=_HookTarget("pre_tool_call"), finished=_HookTarget("post_tool_call"))
hooks_mod.AddContext = AddContext
hooks_mod.ToolBlock = ToolBlock
hooks_mod.TurnInput = TurnInput
hooks_mod.ToolProposed = ToolProposed
hooks_mod.ToolFinished = ToolFinished

sys.modules["hermes_sdk"] = sdk
sys.modules["hermes_sdk.hooks"] = hooks_mod

# Load dist/hermes as a real package
pkg_name = "ms_hermes_test_pkg"
pkg_spec = importlib.util.spec_from_file_location(
    pkg_name, str(dist_dir / "__init__.py"), submodule_search_locations=[str(dist_dir)]
)
mod = importlib.util.module_from_spec(pkg_spec)
sys.modules[pkg_name] = mod
pkg_spec.loader.exec_module(mod)

plugin = mod.plugin
cleanups = []
class _Services:
    def __init__(self, d): self.data_dir = d
class _Session:
    def __init__(self, cwd, surface="cli", cron=None):
        self.cwd = str(cwd)
        self.surface = surface
        self.cron = cron
class _SetupCtx:
    def on_cleanup(self, cb): cleanups.append(cb)
class _Ctx:
    def __init__(self, d, cwd, surface="cli", platform="cli", cron=None):
        self.services = _Services(d)
        self.session = _Session(cwd, surface=surface, cron=cron)
        self.platform = platform

plugin.setup_fn(_SetupCtx())
ctx = _Ctx(data_dir, ws_dir, surface="cli", platform="cli")

# 1. Exact registrations
tool_names = sorted(plugin.tools.keys())
assert tool_names == [
    "get_routing_summary",
    "open_scheduler_console",
    "poll_scheduler_run",
    "run_code_implement",
    "run_detail_plan",
], f"Unexpected tools: {tool_names}"
assert sorted(plugin.commands.keys()) == ["model-scheduler", "ms"]
assert sorted(plugin.hooks.keys()) == ["post_tool_call", "pre_llm_call", "pre_tool_call"]
assert len(plugin.skills) == 1 and plugin.skills[0][0] == "model-scheduler"

# 2. Real stdio bridge calls
summary = plugin.tools["get_routing_summary"](ctx)
assert "Model Scheduler" in summary, summary

console_out = plugin.tools["open_scheduler_console"](ctx, openBrowser=False)
assert "http://127.0.0.1:" in console_out, console_out

cmd_status = plugin.commands["ms"](ctx, "status")
assert "Model Scheduler" in cmd_status, cmd_status

cmd_mode = plugin.commands["ms"](ctx, "mode global")
assert "global" in cmd_mode, cmd_mode

# 3. pre_llm_call returns AddContext in global mode
turn_ev = types.SimpleNamespace(session_id="py-s1", user_message="Refactor auth module")
add_ctx = plugin.hooks["pre_llm_call"](ctx, turn_ev)
assert isinstance(add_ctx, AddContext) and "Global Mode Active" in add_ctx.text

# 4. Guarded depth=1 becomes no-op
os.environ["MODEL_SCHEDULER_DEPTH"] = "1"
assert plugin.hooks["pre_llm_call"](ctx, turn_ev) is None
del os.environ["MODEL_SCHEDULER_DEPTH"]

# 5. Cleanup terminates bridge child cleanly
for cb in cleanups:
    cb()

print(json.dumps({"ok": True, "tools": tool_names}))
`;
    try {
      await writeFile(harnessPath, pyScript, 'utf8');
      const out = execFileSync('python3', ['-B', harnessPath, distHermesDir, dataDir, wsDir], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', PYTHONDONTWRITEBYTECODE: '1' },
      });
      const parsed = JSON.parse(out.trim());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.tools.length, 5);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(wsDir, { recursive: true, force: true });
    }
  });
});
