import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyOpencodeBoundary } from '#compliance/verify-opencode-boundary.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('OpenCode dist & compliance boundary', () => {
  it('passes locale completeness check across all 6 languages', async () => {
    const res = await verifyLocales({
      coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
      overlayDir: join(repoRoot, 'adapters', 'opencode', 'src', 'ui', 'locales-overlay'),
    });
    assert.equal(res.langCount, 6);
    assert.ok(res.keyCount >= 600);
  });

  it('passes full dist/opencode boundary verification with required exports', async () => {
    const distDir = join(repoRoot, 'dist', 'opencode');
    assert.ok(existsSync(join(distDir, 'dist', 'server.js')));
    assert.ok(existsSync(join(distDir, 'dist', 'rpc.js')));
    assert.ok(existsSync(join(distDir, 'dist', 'tui.js')));
    assert.ok(existsSync(join(distDir, 'dist', 'ui', 'index.html')));
    assert.ok(existsSync(join(distDir, 'dist', 'ui', 'console.js')));
    assert.ok(existsSync(join(distDir, 'dist', 'ui', 'console.css')));
    assert.ok(existsSync(join(distDir, 'gui', 'plugin.toml')));
    assert.ok(existsSync(join(distDir, 'gui', 'init.js')));

    const res = await verifyOpencodeBoundary({ distOpencodeDir: distDir });
    assert.equal(res.ok, true);

    const guiPkgKeys = Object.keys(JSON.parse(await readFile(join(distDir, 'gui', 'locales', 'en.json'), 'utf8'))).sort();
    for (const lang of ['zh', 'ja', 'ko', 'ru', 'la']) {
      const otherKeys = Object.keys(JSON.parse(await readFile(join(distDir, 'gui', 'locales', `${lang}.json`), 'utf8'))).sort();
      assert.deepEqual(otherKeys, guiPkgKeys, `GUI locale keys mismatch for ${lang}`);
    }
  });

  it('translates OpenCode cross-platform errors and release-check messages cleanly', async () => {
    const { translateServerMessage } = await import('#opencode/ui/i18n.js');

    assert.equal(
      translateServerMessage('zh', 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.'),
      '自定义渠道不可绑定官方 DeepSeek Harness CLI',
    );
    assert.equal(
      translateServerMessage('en', 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.'),
      'Custom providers cannot bind the official DeepSeek Harness CLI',
    );
    assert.equal(translateServerMessage('zh', 'No GitHub release published yet.'), '仓库尚未发布 GitHub Release');
    assert.equal(translateServerMessage('zh', 'Up to date (v3.0.2).'), '已是最新版本 v3.0.2');
    assert.equal(translateServerMessage('zh', 'New version v3.1.0 available. Run: opencode plugin update'), '发现新版本 v3.1.0');
  });

  it('onTopUpdateClick invokes isEditingFormInput cleanly without ReferenceError', async () => {
    const { createOpencodeExtensions } = await import('#opencode/ui/opencode-extensions.js');
    const toasts = [];
    let opened = false;
    let rendered = 0;
    let isEditingCalled = false;
    const ext = createOpencodeExtensions({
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
        updaterStatus: { lastCheck: { status: 'up_to_date', hasUpdate: false, message: 'Up to date (v3.0.2).' } },
      }),
      runMutation: async (_b, fn) => fn(1),
      showToast: (m) => toasts.push(m),
      render: () => { rendered += 1; },
      renderAfterMutation: () => {},
      isEditingFormInput: () => { isEditingCalled = true; return false; },
      syncHeaderHealth: () => {},
      translateServerMessage: (_l, s) => s,
      topUpdateBtn: { disabled: false },
      FALLBACK_VERSION: '3.0.2',
    });
    await ext.onTopUpdateClick({ topUpdateBtn: { disabled: false }, openUpdaterEntry: () => { opened = true; } });
    assert.equal(isEditingCalled, true);
    assert.equal(rendered, 1);
    assert.equal(opened, false);
    assert.deepEqual(toasts, ['Up to date (v3.0.2).']);
  });
});
