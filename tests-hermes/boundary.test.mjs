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
        data: { pluginVersion: '3.5.1', updaterStatus: { updateCommand: 'hermes plugins update model-scheduler' } },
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
      FALLBACK_VERSION: '3.5.1',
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
});
