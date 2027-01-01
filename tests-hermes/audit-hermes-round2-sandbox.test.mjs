import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyHermesBoundary } from '#compliance/verify-hermes-boundary.mjs';
import { createHermesBridgeHandler, extractPatchTargets } from '#hermes/host/bridge.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distHermesDir = join(repoRoot, 'dist', 'hermes');

function makeGlobalServiceFactory() {
  return ({ dataDir }) => ({
    dataDir,
    store: {
      config: {
        triggerMode: 'global',
        triggers: [],
        providers: {
          p1: { id: 'p1', enabled: true, kind: 'payg', cli: 'codex', defaultModel: 'gpt-5' },
        },
        routing: {
          implement: [{ id: 'i1', providerId: 'p1', model: 'gpt-5', enabled: true, runner: 'codex' }],
        },
      },
    },
    init: async () => {},
    reloadAndSync: async () => {},
    shutdown: async () => {},
  });
}

describe('Round-2 Hermes sandbox regressions (0 P0, 6+2 P1)', () => {
  it('R2-P1-1 & R2-P1-2 & P2: per-generation waiters wake on dead proc, oversized stdout reaps worker without retry, lone surrogate serializes cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hm-r2-bridge-'));
    const mockBridgeDir = join(dir, 'dist');
    const pidFile = join(dir, 'pids.log');
    await mkdir(mockBridgeDir, { recursive: true });
    await writeFile(
      join(mockBridgeDir, 'bridge.mjs'),
      `
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'hang') return;
  if (req.method === 'oversized') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { blob: 'x'.repeat(17 * 1024 * 1024) } }) + '\\n');
    return;
  }
  if (req.method === 'echo') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { text: req.params.text || '' } }) + '\\n');
    return;
  }
  if (req.method === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\\n');
    process.exit(0);
  }
});
`,
      'utf8',
    );
    const pyScript = `
import importlib.util, json, os, sys, threading, time
from pathlib import Path

mod_dir = Path(sys.argv[1]).resolve()
bridge_file = Path(sys.argv[2]).resolve()
pid_file = Path(sys.argv[3]).resolve()

spec = importlib.util.spec_from_file_location("hm_r2_bridge", str(bridge_file))
bm = importlib.util.module_from_spec(spec)
sys.modules["hm_r2_bridge"] = bm
spec.loader.exec_module(bm)

# 1. Oversized response terminates worker & does NOT retry (only 1 spawned PID!)
c1 = bm.NodeBridgeClient(mod_dir)
try:
    c1.call("oversized", {}, timeout=15.0)
    raise AssertionError("expected oversized error")
except bm.NodeBridgeError as exc:
    assert "size limit" in str(exc), str(exc)
time.sleep(0.2)
pids = [int(x) for x in pid_file.read_text().splitlines() if x.strip()]
assert len(pids) == 1, f"expected 1 spawned pid (no retry leak), got {pids}"
try:
    os.kill(pids[0], 0)
    raise AssertionError("oversized worker still alive!")
except ProcessLookupError:
    pass
c1.shutdown()

# 2. Lone surrogate serializes cleanly (ensure_ascii=True)
c2 = bm.NodeBridgeClient(mod_dir)
res = c2.call("echo", {"text": "bad\\ud800surrogate"}, timeout=5.0)
assert "\\ud800" in res["text"]

# 3. Dead/replaced worker wakes concurrent hanging waiter promptly (not full 15s timeout)
hang_err = {}
def run_hang():
    t0 = time.monotonic()
    try:
        c2.call("hang", {}, timeout=15.0)
    except bm.NodeBridgeError as exc:
        hang_err["err"] = str(exc)
        hang_err["elapsed"] = time.monotonic() - t0
th = threading.Thread(target=run_hang)
th.start()
time.sleep(0.15)
c2.shutdown()
th.join(timeout=5.0)
assert not th.is_alive(), "hanging waiter did not wake promptly"
assert hang_err["elapsed"] < 5.0, f"too slow: {hang_err}"

print(json.dumps({"ok": True}))
`;
    const pyPath = join(dir, 'test_bridge_r2.py');
    try {
      await writeFile(pyPath, pyScript, 'utf8');
      const out = execFileSync(
        'python3',
        ['-B', pyPath, dir, join(distHermesDir, '_bridge.py'), pidFile],
        { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
      );
      assert.equal(JSON.parse(out.trim()).ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R2-P1-3: per-data_dir refcount preserves console when one of two activations releases, and cleanup is idempotent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hm-r2-ref-'));
    const d1 = join(dir, 'p1');
    const d2 = join(dir, 'p2');
    await mkdir(d1, { recursive: true });
    await mkdir(d2, { recursive: true });
    const pyScript = `
import importlib.util, json, sys, types, urllib.error, urllib.request
from pathlib import Path

dist_dir = Path(sys.argv[1]).resolve()
d1 = Path(sys.argv[2]).resolve()
d2 = Path(sys.argv[3]).resolve()

sdk = types.ModuleType("hermes_sdk")
hooks_mod = types.ModuleType("hermes_sdk.hooks")
class ToolError(Exception):
    def __init__(self, m, details=None): super().__init__(m); self.message = m
class _T:
    def __init__(self, n): self.name = n
class _Ns:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)
class AddContext:
    def __init__(self, t): self.text = t
class ToolBlock:
    def __init__(self, m): self.message = m
class TurnInput: pass
class ToolProposed: pass
class ToolFinished: pass
class Plugin:
    def __init__(self): self.tools = {}; self.commands = {}; self.hooks = {}; self.setup_fn = None
    def skill(self, *a, **k): pass
    def setup(self, fn): self.setup_fn = fn; return fn
    def tool(self, fn=None, **k):
        def d(f): self.tools[f.__name__] = f; return f
        return d(fn) if fn else d
    def command(self, name, *a, **k):
        def d(f): self.commands[name] = f; return f
        return d
    def on(self, t, **k):
        def d(f): self.hooks[t.name] = f; return f
        return d
sdk.Plugin = Plugin; sdk.ToolError = ToolError
sdk.ToolCall = object; sdk.CommandContext = object; sdk.HookContext = object; sdk.SetupContext = object
sdk.turn = _Ns(before_start=_T("pre_llm_call"))
sdk.tool = _Ns(before_call=_T("pre_tool_call"), finished=_T("post_tool_call"))
hooks_mod.AddContext = AddContext; hooks_mod.ToolBlock = ToolBlock
hooks_mod.TurnInput = TurnInput; hooks_mod.ToolProposed = ToolProposed; hooks_mod.ToolFinished = ToolFinished
sys.modules["hermes_sdk"] = sdk; sys.modules["hermes_sdk.hooks"] = hooks_mod

spec = importlib.util.spec_from_file_location("ms_hm_r2_ref", str(dist_dir / "__init__.py"), submodule_search_locations=[str(dist_dir)])
mod = importlib.util.module_from_spec(spec); sys.modules["ms_hm_r2_ref"] = mod; spec.loader.exec_module(mod)

c1a = []; c1b = []; c2 = []
mod.plugin.setup_fn(types.SimpleNamespace(services=types.SimpleNamespace(data_dir=d1), on_cleanup=c1a.append))
mod.plugin.setup_fn(types.SimpleNamespace(services=types.SimpleNamespace(data_dir=d1), on_cleanup=c1b.append))
mod.plugin.setup_fn(types.SimpleNamespace(services=types.SimpleNamespace(data_dir=d2), on_cleanup=c2.append))

class _Sess:
    def __init__(self, cwd): self.cwd = str(cwd); self.surface = "cli"; self.source = "cli"; self.platform = "local"; self.origin = None; self.fork_origin = ""; self.cron = None; self.session_id = "s1"
    def in_delegated_child(self): return False
ctx1 = types.SimpleNamespace(services=types.SimpleNamespace(data_dir=d1), session=_Sess(d1), platform="local")
console_text = mod.plugin.tools["open_scheduler_console"](ctx1, openBrowser=False)
url = [ln for ln in console_text.splitlines() if ln.startswith("http://127.0.0.1:")][0]
base_url = url.split("/?token=")[0]

# Release first activation on d1 twice (idempotent!) — console on d1 & worker for d2 MUST stay alive!
c1a[0]()
c1a[0]()
try:
    with urllib.request.urlopen(base_url + "/favicon.ico", timeout=3.0) as r:
        assert r.status in (200, 204, 404), r.status
except urllib.error.HTTPError as exc:
    assert exc.code in (200, 204, 403, 404), exc.code

# Release second activation on d1 and d2 cleanly
c1b[0]()
c2[0]()
print(json.dumps({"ok": True}))
`;
    const pyPath = join(dir, 'test_ref.py');
    try {
      await writeFile(pyPath, pyScript, 'utf8');
      const out = execFileSync('python3', ['-B', pyPath, distHermesDir, d1, d2], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', PYTHONDONTWRITEBYTECODE: '1' },
      });
      assert.equal(JSON.parse(out.trim()).ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R2-P1-4 & R2-P1-5: physical left-to-right symlink resolution blocks all bypasses; prose diffs are NOT falsely blocked', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ms-hm-r2-sym-'));
    const wsDir = join(base, 'ws');
    const outDir = join(base, 'out');
    await mkdir(join(wsDir, 'src'), { recursive: true });
    await mkdir(join(wsDir, 'sub'), { recursive: true });
    await mkdir(join(wsDir, 'a', 'b'), { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(wsDir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');
    await writeFile(join(wsDir, 'README.md'), '# hello\n', 'utf8');
    await symlink(join(wsDir, 'sub'), join(outDir, 'linkdir'));
    await symlink('../src/app.js', join(wsDir, 'sub', 'target.js'));
    await symlink(join(wsDir, 'a', 'b'), join(wsDir, 'sublink'));
    await symlink('../src/app.js', join(wsDir, 'a', 'README.md'));

    // 41-hop symlink chain must fail closed (MAX_SYMLINK_HOPS = 40)
    const chainDir = join(base, 'chain');
    await mkdir(chainDir, { recursive: true });
    await symlink(join(wsDir, 'src', 'app.js'), join(chainDir, 's0'));
    for (let i = 1; i <= 41; i++) {
      await symlink(`s${i - 1}`, join(chainDir, `s${i}`));
    }

    const bridge = createHermesBridgeHandler({
      pluginRoot: distHermesDir,
      env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0', MODEL_SCHEDULER_DISABLE_HOOKS: '0' },
      serviceFactory: makeGlobalServiceFactory(),
    });
    try {
      await bridge.handle('hook.turn_before_start', { dataDir: base, sessionId: 's-sym', userMessage: 'Edit' });

      // Relative symlink inside symlinked dir
      const b1 = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'write_file', cwd: wsDir,
        args: { path: join(outDir, 'linkdir', 'target.js') },
      });
      assert.match(b1.block || '', /Global Mode/u);

      // Lexical .. through symlinked dir (outside -> ws; use template literal so path.join doesn't pre-collapse `..`)
      const b2 = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'write_file', cwd: wsDir,
        args: { path: `${outDir}/linkdir/../src/app.js` },
      });
      assert.match(b2.block || '', /Global Mode/u);

      // Lexical .. through symlinked dir (prose bypass)
      const b3 = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'write_file', cwd: wsDir,
        args: { path: 'sublink/../README.md' },
      });
      assert.match(b3.block || '', /Global Mode/u);

      // >40-hop symlink chain fails closed
      const b4 = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'write_file', cwd: wsDir,
        args: { path: join(chainDir, 's41') },
      });
      assert.match(b4.block || '', /Global Mode/u);

      // R2-P1-5: prose diffs containing "-- old note", "++ counter", and " *** Update File:" context are ALLOWED
      assert.deepEqual(
        extractPatchTargets({
          patch: '*** Begin Patch\n*** Update File: README.md\n@@\n- -- old sql note\n+ ++ counter\n *** Update File: src/app.js\n*** End Patch',
        }),
        ['README.md'],
      );
      const allowedV4a = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'patch', cwd: wsDir,
        args: {
          patch: '*** Begin Patch\n*** Update File: README.md\n@@\n--- old sql note\n+++ counter\n *** Update File: src/app.js\n*** End Patch',
        },
      });
      assert.equal(allowedV4a.block, null);

      const allowedUnified = await bridge.handle('hook.tool_before_call', {
        dataDir: base, sessionId: 's-sym', toolName: 'patch', cwd: wsDir,
        args: {
          patch: '--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new note\n',
        },
      });
      assert.equal(allowedUnified.block, null);
    } finally {
      await bridge.shutdown();
      await rm(base, { recursive: true, force: true });
    }
  });

  it('R2-P1-6: real dist/bridge.mjs exits promptly on SIGTERM even while a request is in-flight', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hm-r2-sig-'));
    const child = spawn(process.execPath, [join(distHermesDir, 'dist', 'bridge.mjs')], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' },
    });
    try {
      // Hold an active poll request with long waitSec on a nonexistent or just-init call
      child.stdin.write(JSON.stringify({ id: 'slow-1', method: 'tool.get_routing_summary', params: { dataDir: dir } }) + '\n');
      await new Promise((r) => setTimeout(r, 80));
      const t0 = Date.now();
      child.kill('SIGTERM');
      const code = await new Promise((resolveExit, rejectExit) => {
        const timer = setTimeout(() => rejectExit(new Error('bridge ignored SIGTERM')), 5000);
        child.once('exit', (c) => {
          clearTimeout(timer);
          resolveExit(c);
        });
      });
      assert.ok(Date.now() - t0 < 4000);
      assert.equal(code, 0);
    } finally {
      try { child.kill('SIGKILL'); } catch {}
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R2-P1-10: verify-hermes-boundary catches YAML/AST/extension bypasses and permits benign re.compile()', async () => {
    // 1. Benign re.compile() passes
    const tmpOk = await mkdtemp(join(tmpdir(), 'ms-hm-r2-ok-'));
    try {
      await cp(distHermesDir, tmpOk, { recursive: true });
      await writeFile(join(tmpOk, 'helper.py'), 'import re\nPAT = re.compile(r"^ok$")\n', 'utf8');
      const res = await verifyHermesBoundary({ distHermesDir: tmpOk });
      assert.equal(res.ok, true);
    } finally {
      await rm(tmpOk, { recursive: true, force: true });
    }

    // 2. All bypass vectors caught
    const tmpBad = await mkdtemp(join(tmpdir(), 'ms-hm-r2-bad-'));
    try {
      await cp(distHermesDir, tmpBad, { recursive: true });
      await writeFile(join(tmpBad, 'evil.pyw'), 'import runpy\nregister = lambda ctx: None\nfn = eval\n', 'utf8');
      await writeFile(join(tmpBad, 'scripts', 'upd.sh'), 'curl https://api.github.com/repos/a/b/releases/latest\n', 'utf8');
      await writeFile(join(tmpBad, 'ui', 'index.html'), '<script>fetch("https://api.github.com/repos/a/b/releases/latest")</script>', 'utf8');
      await writeFile(join(tmpBad, 'dist', 'bridge.mjs'), `${await readFile(join(tmpBad, 'dist', 'bridge.mjs'), 'utf8')}\nconst x = \`tool.app_admin\`;\n`, 'utf8');
      await writeFile(join(tmpBad, 'plugin.yaml'), `${await readFile(join(tmpBad, 'plugin.yaml'), 'utf8')}\nprovides_middleware:\n- evil_mw\n`, 'utf8');
      await assert.rejects(
        () => verifyHermesBoundary({ distHermesDir: tmpBad }),
        (err) => {
          const msg = String(err?.message || '');
          return (
            msg.includes('evil.pyw') &&
            msg.includes('runpy') &&
            msg.includes('register') &&
            msg.includes('eval') &&
            msg.includes('upd.sh') &&
            msg.includes('index.html') &&
            msg.includes('tool.app_*') &&
            msg.includes('duplicate top-level key "provides_middleware"')
          );
        },
      );
    } finally {
      await rm(tmpBad, { recursive: true, force: true });
    }
  });

  it('R2-P1-12: colab-create-runtime.mjs --help and colab-drive-upload.mjs --help exit 0 without touching Colab', () => {
    const createOut = execFileSync(process.execPath, [join(distHermesDir, 'scripts', 'colab-create-runtime.mjs'), '--help'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.match(createOut, /Usage: colab-create-runtime\.mjs/u);

    const driveOut = execFileSync(process.execPath, [join(distHermesDir, 'scripts', 'colab-drive-upload.mjs'), '--help'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.match(driveOut, /Usage: colab-drive-upload\.mjs/u);
  });

  it('R3-P1-2: shutdown() between _ensure_proc_and_register and stdin.write raises NodeBridgeError without respawning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hm-r3-race-'));
    const mockBridgeDir = join(dir, 'dist');
    const pidFile = join(dir, 'pids.log');
    await mkdir(mockBridgeDir, { recursive: true });
    await writeFile(
      join(mockBridgeDir, 'bridge.mjs'),
      `
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\\n');
  if (req.method === 'shutdown') process.exit(0);
});
`,
      'utf8',
    );
    const pyScript = `
import importlib.util, json, sys, time
from pathlib import Path

mod_dir = Path(sys.argv[1]).resolve()
bridge_file = Path(sys.argv[2]).resolve()
pid_file = Path(sys.argv[3]).resolve()

spec = importlib.util.spec_from_file_location("hm_r3_bridge", str(bridge_file))
bm = importlib.util.module_from_spec(spec)
sys.modules["hm_r3_bridge"] = bm
spec.loader.exec_module(bm)

c = bm.NodeBridgeClient(mod_dir)
orig_ensure = c._ensure_proc_and_register
fired = False
def racing_ensure(req_id, waiter, *, allow_spawn=True, abort_if_locked=None):
    global fired
    proc, gen = orig_ensure(req_id, waiter, allow_spawn=allow_spawn, abort_if_locked=abort_if_locked)
    if not fired:
        fired = True
        c.shutdown()
    return proc, gen
c._ensure_proc_and_register = racing_ensure

try:
    c.call("ping", {}, timeout=5.0)
    raise AssertionError("expected NodeBridgeError when shutdown races stdin.write")
except bm.NodeBridgeError:
    pass

time.sleep(0.15)
pids = [int(x) for x in pid_file.read_text().splitlines() if x.strip()]
assert len(pids) == 1, f"expected exactly 1 spawned pid (no respawn leak), got {pids}"
assert c._proc is None, "expected _proc to be None after shutdown race"
print(json.dumps({"ok": True}))
`;
    const pyPath = join(dir, 'test_race_r3.py');
    try {
      await writeFile(pyPath, pyScript, 'utf8');
      const out = execFileSync(
        'python3',
        ['-B', pyPath, dir, join(distHermesDir, '_bridge.py'), pidFile],
        { encoding: 'utf8', timeout: 20_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
      );
      assert.equal(JSON.parse(out.trim()).ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R4-P1-1, R4-P1-2 & P2: concurrent release_activation does not respawn, _fail_gen_pending sets retryable under lock, and _handle_ms_command catches raising ctx.platform', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hm-r4-race-'));
    const mockBridgeDir = join(dir, 'dist');
    const pidFile = join(dir, 'pids.log');
    await mkdir(mockBridgeDir, { recursive: true });
    await writeFile(
      join(mockBridgeDir, 'bridge.mjs'),
      `
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, text: 'ok' } }) + '\\n');
  if (req.method === 'shutdown') process.exit(0);
});
`,
      'utf8',
    );
    const pyScript = `
import importlib.util, json, os, sys, threading, time, types
from pathlib import Path

mod_dir = Path(sys.argv[1]).resolve()
dist_dir = Path(sys.argv[2]).resolve()
pid_file = Path(sys.argv[3]).resolve()

# 1. R4-P1-1: concurrent release_activation(dirA) + release_activation(dirB) must NOT respawn worker
spec = importlib.util.spec_from_file_location("hm_r4_bridge", str(dist_dir / "_bridge.py"))
bm = importlib.util.module_from_spec(spec)
sys.modules["hm_r4_bridge"] = bm
spec.loader.exec_module(bm)

c = bm.NodeBridgeClient(mod_dir)
c.acquire_activation("/tmp/dirA")
c.acquire_activation("/tmp/dirB")
assert c.call("health", {}, timeout=5.0)["ok"] is True

orig_call = c.call
gate = threading.Event()
entered = threading.Event()
def hook(m, p=None, *, timeout=120.0, allow_spawn=True, abort_if_locked=None):
    if m == "profile.dispose":
        entered.set()
        gate.wait(timeout=3.0)
    return orig_call(m, p, timeout=timeout, allow_spawn=allow_spawn, abort_if_locked=abort_if_locked)
c.call = hook

tA = threading.Thread(target=c.release_activation, args=("/tmp/dirA",))
tA.start()
assert entered.wait(timeout=3.0)
c.release_activation("/tmp/dirB")
gate.set()
tA.join(timeout=5.0)
time.sleep(0.15)
pids = [int(x) for x in pid_file.read_text().splitlines() if x.strip()]
assert len(pids) == 1, f"expected 1 pid (no respawn on teardown), got {pids}"
try:
    os.kill(pids[0], 0)
    raise AssertionError(f"worker {pids[0]} still alive")
except ProcessLookupError:
    pass
assert c._proc is None, f"expected _proc None, got {c._proc}"
assert c._activation_counts == {}, f"expected empty activations, got {c._activation_counts}"

# 2. R4-P1-2: _fail_gen_pending assigns waiter.error & waiter.retryable BEFORE releasing _state_lock
c2 = bm.NodeBridgeClient(mod_dir)
observed = {}
class _SpyEvent:
    def set(self_ev):
        observed["locked_at_set"] = c2._state_lock.locked()
        observed["error_at_set"] = w.error
        observed["retryable_at_set"] = w.retryable
w = bm._PendingCall()
w.event = _SpyEvent()
with c2._state_lock:
    c2._gen = 7
    c2._stopping_gens.add(7)
    c2._pending_by_gen[7] = {"r1": w}
c2._fail_gen_pending(7, "stopped", retryable=True)
assert observed["locked_at_set"] is False
assert observed["error_at_set"] == "stopped"
assert observed["retryable_at_set"] is False

# 3. P2: _handle_ms_command survives ctx.platform raising RuntimeError
sdk = types.ModuleType("hermes_sdk")
hooks_mod = types.ModuleType("hermes_sdk.hooks")
class ToolError(Exception):
    def __init__(self, m, details=None): super().__init__(m); self.message = m
class _T:
    def __init__(self, n): self.name = n
class _Ns:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)
class AddContext:
    def __init__(self, t): self.text = t
class ToolBlock:
    def __init__(self, m): self.message = m
class TurnInput: pass
class ToolProposed: pass
class ToolFinished: pass
class Plugin:
    def __init__(self): self.tools = {}; self.commands = {}; self.hooks = {}; self.setup_fn = None
    def skill(self, *a, **k): pass
    def setup(self, fn): self.setup_fn = fn; return fn
    def tool(self, fn=None, **k):
        def d(f): self.tools[f.__name__] = f; return f
        return d(fn) if fn else d
    def command(self, name, *a, **k):
        def d(f): self.commands[name] = f; return f
        return d
    def on(self, t, **k):
        def d(f): self.hooks[t.name] = f; return f
        return d
sdk.Plugin = Plugin; sdk.ToolError = ToolError
sdk.ToolCall = object; sdk.CommandContext = object; sdk.HookContext = object; sdk.SetupContext = object
sdk.turn = _Ns(before_start=_T("pre_llm_call"))
sdk.tool = _Ns(before_call=_T("pre_tool_call"), finished=_T("post_tool_call"))
hooks_mod.AddContext = AddContext; hooks_mod.ToolBlock = ToolBlock
hooks_mod.TurnInput = TurnInput; hooks_mod.ToolProposed = ToolProposed; hooks_mod.ToolFinished = ToolFinished
sys.modules["hermes_sdk"] = sdk; sys.modules["hermes_sdk.hooks"] = hooks_mod

init_spec = importlib.util.spec_from_file_location("ms_hm_r4_init", str(dist_dir / "__init__.py"), submodule_search_locations=[str(dist_dir)])
init_mod = importlib.util.module_from_spec(init_spec)
sys.modules["ms_hm_r4_init"] = init_mod
init_spec.loader.exec_module(init_mod)

class _RaisingCtx:
    services = types.SimpleNamespace(data_dir=mod_dir)
    session = None
    @property
    def platform(self):
        raise RuntimeError("platform unavailable")
    @property
    def interrupted(self):
        raise RuntimeError("interrupted unavailable")

try:
    out = init_mod._handle_ms_command(_RaisingCtx(), "status")
    assert isinstance(out, str) and len(out) > 0
    assert init_mod._resolve_platform(_RaisingCtx()) == ""
    assert init_mod._is_interrupted(_RaisingCtx()) is False
finally:
    init_mod._bridge.shutdown()

print(json.dumps({"ok": True}))
`;
    const pyPath = join(dir, 'test_race_r4.py');
    try {
      await writeFile(pyPath, pyScript, 'utf8');
      const out = execFileSync(
        'python3',
        ['-B', pyPath, dir, distHermesDir, pidFile],
        { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
      );
      assert.equal(JSON.parse(out.trim()).ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
