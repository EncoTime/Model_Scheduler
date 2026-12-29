import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyCodexBoundary } from '#compliance/verify-codex-boundary.mjs';
import { verifyLocales } from '#compliance/verify-locales.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Codex dist & compliance boundary', () => {
  it('passes locale completeness check across all 6 languages', async () => {
    const res = await verifyLocales({
      coreDir: join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
      overlayDir: join(repoRoot, 'adapters', 'codex', 'src', 'ui', 'locales-overlay'),
    });
    assert.equal(res.langCount, 6);
    assert.ok(res.keyCount >= 600);
  });

  it('passes full dist/codex & dist/codex-marketplace boundary verification', async () => {
    const distDir = join(repoRoot, 'dist', 'codex');
    const mktDir = join(repoRoot, 'dist', 'codex-marketplace');
    assert.ok(existsSync(join(distDir, 'plugin.json')));
    assert.ok(existsSync(join(distDir, 'mcp.json')));
    assert.ok(existsSync(join(distDir, 'hooks', 'hooks.json')));
    assert.ok(existsSync(join(distDir, 'server', 'index.mjs')));
    assert.ok(existsSync(join(distDir, 'scripts', 'hook.mjs')));
    assert.ok(existsSync(join(distDir, 'skills', 'tri-model-workflow', 'SKILL.md')));
    assert.ok(existsSync(join(distDir, 'ui', 'index.html')));
    assert.ok(existsSync(join(distDir, 'ui', 'console.js')));
    assert.ok(existsSync(join(distDir, 'ui', 'console.css')));
    assert.ok(existsSync(join(mktDir, '.agents', 'plugins', 'marketplace.json')));

    const res = await verifyCodexBoundary({ distCodexDir: distDir, marketplaceDir: mktDir });
    assert.equal(res.ok, true);

    const mkt = JSON.parse(await readFile(join(mktDir, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
    assert.equal(mkt.name, 'model-scheduler-marketplace');
    assert.equal(mkt.plugins[0].name, 'model-scheduler');
  });

  it('translates Codex-specific errors, duplicate subscriptions, and release-check messages cleanly', async () => {
    const { t, translateServerMessage } = await import('#codex/ui/i18n.js');

    assert.equal(t('zh', 'subChannelsTab'), 'Codex');
    assert.equal(t('en', 'subChannelsTab'), 'Codex');
    assert.equal(
      translateServerMessage('zh', 'Custom providers cannot bind the built-in codex subscription CLI.'),
      '自定义渠道不可绑定内置 Codex CLI',
    );
    assert.equal(
      translateServerMessage('en', 'Custom providers cannot bind the built-in codex subscription CLI.'),
      'Custom providers cannot bind the built-in Codex CLI',
    );
    assert.equal(
      translateServerMessage('zh', 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.'),
      '自定义渠道不可绑定官方 DeepSeek Harness CLI',
    );
    assert.equal(
      translateServerMessage('en', 'Custom providers cannot bind the official DeepSeek Harness subscription CLI.'),
      'Custom providers cannot bind the official DeepSeek Harness CLI',
    );
    assert.equal(
      translateServerMessage('zh', 'Antigravity is a single official subscription channel and cannot be added more than once.'),
      'Antigravity 为单一官方订阅渠道，不可重复添加',
    );
    assert.equal(
      translateServerMessage('zh', 'DeepSeek Harness is a single official subscription channel and cannot be added more than once.'),
      'DeepSeek Harness 为单一官方订阅渠道，不可重复添加',
    );
    assert.equal(translateServerMessage('zh', 'No GitHub release published yet.'), '仓库尚未发布 GitHub Release');
    assert.equal(translateServerMessage('en', 'No GitHub release published yet.'), 'No GitHub Releases published yet');
    assert.equal(translateServerMessage('zh', 'Up to date (v3.0.2).'), '已是最新版本 v3.0.2');
    assert.equal(translateServerMessage('zh', 'New version v3.1.0 available. Run: codex plugin ...'), '发现新版本 v3.1.0');
    assert.equal(translateServerMessage('zh', 'HTTP 403 while checking EncoTime/Model_Scheduler'), 'GitHub API 返回 HTTP 403');
  });

  it('onTopUpdateClick invokes isEditingFormInput cleanly without ReferenceError', async () => {
    const { createCodexExtensions } = await import('#codex/ui/codex-extensions.js');
    const toasts = [];
    let opened = false;
    let rendered = 0;
    let isEditingCalled = false;
    const ext = createCodexExtensions({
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
