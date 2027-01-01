import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyHermesBoundary } from '#compliance/verify-hermes-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { HERMES_PLATFORM_PROFILE, createHermesExtensions } from '#hermes/ui/hermes-extensions.js';
import { t, translateServerMessage } from '#hermes/ui/i18n.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hermesDir = join(repoRoot, 'adapters', 'hermes');
const distHermesDir = join(repoRoot, 'dist', 'hermes');

describe('Hermes dist & compliance boundary', () => {
  it('passes locale completeness check across all 6 languages', async () => {
    const res = await verifyLocales({
      coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
      overlayDir: join(hermesDir, 'src', 'ui', 'locales-overlay'),
    });
    assert.equal(res.langCount, 6);
    assert.ok(res.keyCount >= 795);
  });

  it('passes CSS style rules and full dist/hermes boundary verification', async () => {
    await verifyStyleRules({
      cssPaths: [join(hermesDir, 'src', 'ui', 'styles', 'tokens.css')],
      clientDirs: [],
      allowColorLiterals: true,
    });
    await verifyStyleRules({
      cssPaths: [join(hermesDir, 'src', 'ui', 'styles', 'adapter.css')],
      clientDirs: [join(hermesDir, 'src', 'ui')],
    });
    const res = await verifyHermesBoundary({ distHermesDir });
    assert.equal(res.ok, true);
    assert.ok(res.scannedFiles >= 10);
  });

  it('translates Hermes-specific messages cleanly and sets empty builtinProviderId', () => {
    assert.equal(HERMES_PLATFORM_PROFILE.id, 'hermes');
    assert.equal(HERMES_PLATFORM_PROFILE.builtinProviderId, '');
    assert.match(t('zh', 'triggerModeKeywordsHint'), /Hermes/u);
    assert.match(
      translateServerMessage('zh', 'Custom providers cannot bind the official Antigravity subscription CLI.'),
      /Antigravity/u,
    );
  });

  it('hides top check-update button and renders manual Hermes update card (Catalog Rule 3)', async () => {
    let opened = 0;
    const btn = { hidden: false, disabled: false };
    const ext = createHermesExtensions({
      byId: () => null,
      idAttrs: () => '',
      uiState: {
        data: { pluginVersion: '3.7.0', updaterStatus: { updateCommand: 'hermes plugins update model-scheduler' } },
        stateEpoch: 1,
        tab: 'runs',
        updateChecking: false,
      },
      tr: (k) => k,
      esc: (s) => s,
      callTool: async () => {
        throw new Error('app_check_update must not be called in Hermes');
      },
      runMutation: async () => {},
      showToast: () => {},
      render: () => {},
      renderAfterMutation: () => {},
      isEditingFormInput: () => false,
      syncHeaderHealth: () => {},
      translateServerMessage: (_l, m) => m,
      topUpdateBtn: btn,
      FALLBACK_VERSION: '3.7.0',
    });
    ext.syncTopUpdateButton(btn, {}, (k) => k);
    assert.equal(btn.hidden, true);
    await ext.onTopUpdateClick({
      topUpdateBtn: btn,
      openUpdaterEntry: () => {
        opened += 1;
      },
    });
    assert.equal(opened, 1);
    assert.match(ext.runs.renderUpdaterSection(), /hermes plugins update model-scheduler/u);
  });

  it('R1-P0-1: hides topUpdateBtn synchronously during createHermesExtensions mount before app_get_state resolves', async () => {
    const { createHermesExtensions } = await import('../adapters/hermes/src/ui/hermes-extensions.js');
    const btn = { hidden: false, textContent: 'Check Updates' };
    createHermesExtensions({
      byId: () => null,
      idAttrs: (id) => `data-id="${id}"`,
      uiState: { data: null, config: {} },
      tr: (k) => k,
      esc: (s) => String(s ?? ''),
      callTool: async () => {
        throw new Error('init failed');
      },
      runMutation: async () => {},
      isConfigLockedByActiveRun: () => false,
      showToast: () => {},
      render: () => {},
      renderAfterMutation: () => {},
      isEditingFormInput: () => false,
      syncHeaderHealth: () => {},
      translateServerMessage: (_l, m) => m,
      topUpdateBtn: btn,
      FALLBACK_VERSION: '3.7.0',
    });
    assert.equal(btn.hidden, true, 'Hermes must hide Check Updates button immediately upon mount (H4)');
  });

  it('R1-P1-8: syncHermesHostConfig handles providers: null/~ and trailing YAML ... marker cleanly', async () => {
    const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { syncHermesHostConfig } = await import('../adapters/hermes/src/hermes-config-sync.mjs');
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-sync-r1-'));
    try {
      for (const nullVal of ['null', '~']) {
        const homeDir = join(dir, `home-${nullVal === '~' ? 'tilde' : 'null'}`);
        const dataDir = join(dir, `data-${nullVal === '~' ? 'tilde' : 'null'}`);
        const { mkdir } = await import('node:fs/promises');
        await mkdir(homeDir, { recursive: true });
        await writeFile(join(homeDir, 'config.yaml'), `model: gpt-4\nproviders: ${nullVal}\n`, 'utf8');
        await syncHermesHostConfig({
          env: { HERMES_HOME: homeDir },
          dataDir,
          v1BaseUrl: 'http://127.0.0.1:18722/v1',
          bearerToken: 'a'.repeat(64),
          models: [{ id: 'auto' }],
        });
        const out = await readFile(join(homeDir, 'config.yaml'), 'utf8');
        assert.equal((out.match(/^providers:/gmu) || []).length, 1, `Expected single providers: key for ${nullVal}`);
        assert.equal(/^providers:\s*(?:null|~)/mu.test(out), false, `Must replace ${nullVal} value under providers:`);
      }

      const endHome = join(dir, 'home-end');
      const endData = join(dir, 'data-end');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(endHome, { recursive: true });
      await writeFile(join(endHome, 'config.yaml'), 'model: gpt-4\n...\n', 'utf8');
      await syncHermesHostConfig({
        env: { HERMES_HOME: endHome },
        dataDir: endData,
        v1BaseUrl: 'http://127.0.0.1:18722/v1',
        bearerToken: 'a'.repeat(64),
        models: [{ id: 'auto' }],
      });
      const endOut = await readFile(join(endHome, 'config.yaml'), 'utf8');
      const endMarkerIdx = endOut.indexOf('# END MODEL_SCHEDULER_DIRECT_GATEWAY');
      const docEndIdx = endOut.lastIndexOf('...');
      assert.ok(endMarkerIdx > 0, 'Managed block end marker must exist');
      assert.ok(docEndIdx > endMarkerIdx, 'YAML document-end marker (...) must remain after managed block');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R1-P1-9: Python NodeBridgeClient.release_activation prevents TOCTOU shutdown & profile.dispose race', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const pyScript = `
import importlib.util
spec = importlib.util.spec_from_file_location("_bridge", "adapters/hermes/python/_bridge.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class DummyProc:
    def poll(self): return None

# Case 1: concurrent acquire before shutdown(only_if_idle=True) aborts shutdown
c = mod.NodeBridgeClient("/nonexistent")
c._proc = DummyProc()
c._gen = 1
c.acquire_activation("/tmp/profile-a")
orig_lock = c._state_lock
class RaceLock1:
    def __init__(self, inner):
        self._inner = inner; self._armed = True
    def __enter__(self): return self._inner.__enter__()
    def __exit__(self, *a):
        r = self._inner.__exit__(*a)
        if self._armed:
            self._armed = False
            c.acquire_activation("/tmp/profile-a")
        return r
c._state_lock = RaceLock1(orig_lock)
c.release_activation("/tmp/profile-a")
assert c._proc is not None, "shutdown must abort when activation was re-acquired"
assert c._activation_counts.get("/tmp/profile-a") == 1

# Case 2: concurrent acquire before profile.dispose skips dispose cleanly
c2 = mod.NodeBridgeClient("/nonexistent")
c2._proc = DummyProc()
c2._gen = 1
c2.acquire_activation("/tmp/profile-a")
c2.acquire_activation("/tmp/profile-b")
orig_lock2 = c2._state_lock
class RaceLock2:
    def __init__(self, inner):
        self._inner = inner; self._armed = True
    def __enter__(self): return self._inner.__enter__()
    def __exit__(self, *a):
        r = self._inner.__exit__(*a)
        if self._armed:
            self._armed = False
            c2.acquire_activation("/tmp/profile-a")
        return r
c2._state_lock = RaceLock2(orig_lock2)
c2.release_activation("/tmp/profile-a")
assert "/tmp/profile-a" in c2._activation_counts
assert c2._pending_by_gen.get(1, {}) == {}, "profile.dispose must NOT be registered when key was re-acquired"
print("TOCTOU_OK")
`;
    const { stdout } = await execFileAsync('python3', ['-c', pyScript], { timeout: 10000 });
    assert.match(stdout, /TOCTOU_OK/u);
  });
});
