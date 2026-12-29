import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyPiBoundary } from '#compliance/verify-pi-boundary.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Pi dist & compliance boundary', () => {
  it('passes locale completeness check across all 6 languages', async () => {
    const res = await verifyLocales({
      coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
      overlayDir: join(repoRoot, 'adapters', 'pi', 'src', 'ui', 'locales-overlay'),
    });
    assert.equal(res.langCount, 6);
    assert.ok(res.keyCount >= 600);
  });

  it('passes CSS style rules and full dist/pi boundary verification', async () => {
    await verifyStyleRules({
      cssPaths: [join(repoRoot, 'adapters', 'pi', 'src', 'ui', 'styles', 'tokens.css')],
      clientDirs: [],
      allowColorLiterals: true,
    });
    await verifyStyleRules({
      cssPaths: [join(repoRoot, 'adapters', 'pi', 'src', 'ui', 'styles', 'adapter.css')],
      clientDirs: [join(repoRoot, 'adapters', 'pi', 'src', 'ui')],
    });

    const distDir = join(repoRoot, 'dist', 'pi');
    assert.ok(existsSync(join(distDir, 'package.json')));
    assert.ok(existsSync(join(distDir, 'dist', 'extension.js')));
    assert.ok(existsSync(join(distDir, 'scripts', 'colab-drive-upload.mjs')));
    assert.ok(existsSync(join(distDir, 'scripts', 'colab-create-runtime.mjs')));
    assert.ok(existsSync(join(distDir, 'skills', 'model-scheduler', 'SKILL.md')));
    assert.ok(existsSync(join(distDir, 'ui', 'index.html')));
    assert.ok(existsSync(join(distDir, 'ui', 'console.js')));
    assert.ok(existsSync(join(distDir, 'ui', 'console.css')));
    assert.ok(existsSync(join(distDir, 'assets', 'logo.png')));

    const res = await verifyPiBoundary({ distPiDir: distDir });
    assert.equal(res.ok, true);

    const pkg = JSON.parse(await readFile(join(distDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'pi-model-scheduler');
    assert.deepEqual(pkg.pi.extensions, ['./dist/extension.js']);
    assert.deepEqual(pkg.pi.skills, ['./skills/model-scheduler']);

    // Dynamically import the bundled dist/extension.js and verify exact 5 non-admin tools
    const { pathToFileURL } = await import('node:url');
    const mod = await import(pathToFileURL(join(distDir, 'dist', 'extension.js')).href);
    assert.equal(typeof mod.default, 'function');
    const registeredTools = [];
    const registeredCommands = [];
    const registeredEvents = [];
    mod.default({
      registerTool(def) { registeredTools.push(def.name); },
      registerCommand(name) { registeredCommands.push(name); },
      on(ev) { registeredEvents.push(ev); },
    });
    assert.deepEqual(registeredTools.sort(), [
      'get_routing_summary',
      'open_scheduler_console',
      'poll_scheduler_run',
      'run_code_implement',
      'run_detail_plan',
    ]);
    assert.equal(registeredTools.some((n) => n.startsWith('app_')), false);
    assert.deepEqual(registeredCommands.sort(), ['model-scheduler', 'ms']);
    assert.ok(registeredEvents.includes('before_agent_start'));
    assert.ok(registeredEvents.includes('tool_call'));
    assert.ok(registeredEvents.includes('tool_result'));
  });

  it('translates Pi-specific errors, duplicate subscriptions, and release-check messages cleanly', async () => {
    const { t, translateServerMessage } = await import('#pi/ui/i18n.js');

    assert.equal(t('zh', 'subChannelsTab'), 'Pi');
    assert.equal(t('en', 'subChannelsTab'), 'Pi');
    assert.ok(
      translateServerMessage('zh', 'Custom providers cannot bind the built-in pi subscription CLI.').includes('Pi'),
    );
    assert.ok(
      translateServerMessage('en', 'Custom providers cannot bind the built-in pi subscription CLI.').includes('Pi'),
    );
    assert.equal(
      translateServerMessage('zh', 'Antigravity is a single official subscription channel and cannot be added more than once.'),
      'Antigravity 为单一官方订阅渠道，不可重复添加',
    );
    assert.equal(
      translateServerMessage('zh', 'DeepSeek Harness is a single official subscription channel and cannot be added more than once.'),
      'DeepSeek Harness 为单一官方订阅渠道，不可重复添加',
    );
    assert.equal(translateServerMessage('zh', 'Up to date (v3.2.0).'), '已是最新版本 v3.2.0');

    // Verify PiReleaseChecker emits translatable "Up to date" message & strict .tgz asset check
    const { PiReleaseChecker } = await import('#pi/release-check.mjs');
    const checker = new PiReleaseChecker({
      currentVersion: '3.2.0',
      fetchImpl: async () =>
        new Response(JSON.stringify({ tag_name: 'v3.2.0', assets: [{ name: 'pi-model-scheduler-3.2.0.tgz.sha256' }] }), { status: 200 }),
    });
    const st = await checker.check();
    assert.equal(st.lastCheck.assetFound, false);
    assert.equal(translateServerMessage('zh', st.lastCheck.message), '已是最新版本 v3.2.0');
  });

  it('onTopUpdateClick invokes isEditingFormInput cleanly without ReferenceError', async () => {
    const { createPiExtensions } = await import('#pi/ui/pi-extensions.js');
    const toasts = [];
    let opened = false;
    let rendered = 0;
    let isEditingCalled = false;
    const ext = createPiExtensions({
      byId: () => null,
      idAttrs: () => '',
      uiState: {
        data: { updaterStatus: { lastCheck: null } },
        tab: 'runs',
        stateEpoch: 1,
        updateChecking: false,
        dragging: false,
        editingSlot: null,
        inFlightMutations: 0,
      },
      tr: (k) => k,
      esc: (s) => String(s),
      callTool: async () => ({
        updaterStatus: { lastCheck: { status: 'up_to_date', hasUpdate: false, message: 'Up to date (v3.2.0).' } },
      }),
      runMutation: async (_b, fn) => fn(1),
      showToast: (m) => toasts.push(m),
      render: () => { rendered += 1; },
      renderAfterMutation: () => {},
      isEditingFormInput: () => { isEditingCalled = true; return false; },
      syncHeaderHealth: () => {},
      translateServerMessage: (_l, s) => s,
      topUpdateBtn: { disabled: false },
      FALLBACK_VERSION: '3.2.0',
    });
    await ext.onTopUpdateClick({ topUpdateBtn: { disabled: false }, openUpdaterEntry: () => { opened = true; } });
    assert.equal(isEditingCalled, true);
    assert.equal(rendered, 1);
    assert.equal(opened, false);
    assert.deepEqual(toasts, ['Up to date (v3.2.0).']);
  });
});
