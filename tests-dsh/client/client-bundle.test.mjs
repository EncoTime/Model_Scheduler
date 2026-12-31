import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

import { verifyLocales } from '#compliance/verify-locales.mjs';
import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { groupRunsIntoTasks } from '#ui/run-groups.js';
import { getCooldownRemainingMs } from '#ui/refresh-cooldown.js';
import { createDshExtensions } from '#dsh/client/dsh-extensions.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('6-locale dictionaries and DSH web-styling rules pass static checks', async () => {
  const loc = await verifyLocales({
    coreDir: join(rootDir, 'packages', 'ui', 'src', 'locales-core'),
    overlayDir: join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay'),
  });
  assert.equal(loc.langCount, 6);
  assert.ok(loc.keyCount > 500);
  const style = await verifyStyleRules({
    cssPaths: [
      join(rootDir, 'adapters', 'dsh', 'src', 'client', 'styles', 'tokens.css'),
      join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'),
      join(rootDir, 'adapters', 'dsh', 'src', 'client', 'styles', 'adapter.css'),
    ],
    clientDirs: [join(rootDir, 'packages', 'ui', 'src'), join(rootDir, 'adapters', 'dsh', 'src', 'client')],
  });
  assert.equal(style.ok, true);
});

test('run-groups prefers sessionId and falls back to conversationId', () => {
  const groups = groupRunsIntoTasks([
    { id: 'r1', sessionId: 'sess-alpha', stage: 'plan', status: 'succeeded', hostProfile: 'desktop', startedAt: '2026-12-27T10:00:00.000Z', durationMs: 1200 },
    { id: 'r2', conversationId: 'sess-alpha', stage: 'implement', status: 'succeeded', hostProfile: 'web', startedAt: '2026-12-27T10:01:00.000Z', durationMs: 3400 },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].totalRuns, 2);
});

test('refresh cooldown computes remaining time cleanly', () => {
  const now = Date.now();
  assert.ok(getCooldownRemainingMs(now + 5000, now) >= 4900);
  assert.equal(getCooldownRemainingMs(now - 10, now), 0);
});

test('built lib/client.js conforms to DSH lazy-CJS ModuleLoader contract and registers all slots', async () => {
  const bundle = await readFile(join(rootDir, 'dist', 'dsh', 'lib', 'client.js'), 'utf8');
  let registered = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          registered = entry;
        },
      },
    },
    globalThis: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(bundle, sandbox, { filename: 'lib/client.js' });

  assert.ok(registered, 'ModuleLoader.load must be called');
  assert.equal(registered.id, 'dsh-model-scheduler');
  const meta = registered.meta();
  const cssText = meta.stylesheets['console.css'].text();
  assert.ok(cssText.includes('.ms-root'), 'compiled CSS must be exposed in meta.stylesheets');
  assert.ok(cssText.includes('.ms-root .shell'), 'compiled CSS must include unified shell layout');

  const mod = registered.factory((id) => {
    if (id === 'react') {
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useRef: (v) => ({ current: v }),
        useEffect: () => {},
      };
    }
    throw new Error(`Unexpected external require: ${id}`);
  });

  const slots = [];
  const rightTabs = [];
  const disposers = [];
  const mockCtx = {
    locale: {
      register: () => () => {},
      bind: () => (k) => k,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (spec) => {
        slots.push(spec);
        return () => {};
      },
    },
    get: (key) => {
      if (key === 'sidebarRightTabs') {
        return {
          register: (def) => {
            rightTabs.push(def);
            return () => {};
          },
        };
      }
      return undefined;
    },
    effect: (fn) => {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
  };

  mod.apply(mockCtx);
  assert.ok(slots.some((s) => s.name === 'sidebar.panellist' && s.id === 'model-scheduler'));
  assert.ok(slots.some((s) => s.name === 'main' && s.key === 'model-scheduler'));
  assert.ok(slots.some((s) => s.name === 'sidebar.right.pane.tab' && s.key === 'dsh-model-scheduler/console'));
  assert.ok(slots.some((s) => s.name === 'plugins.bundle.config' && s.key === 'dsh-model-scheduler'));
  assert.ok(slots.some((s) => s.name === 'tool.call.toolview' && s.key === 'run_detail_plan'));
  assert.ok(slots.some((s) => s.name === 'tool.call.toolview' && s.key === 'run_code_implement'));
  assert.equal(rightTabs.length, 1);
  assert.equal(rightTabs[0].kind, 'model-scheduler');
  for (const d of disposers) d();
});

test('DSH extensions show Antigravity quota card when configured and explain AI Studio key setup', async () => {
  const ext = createDshExtensions({ uiState: {}, tr: (k) => k });
  assert.equal(ext.routing.isAgyQuotaVisible({ clis: { agy: { installed: false } }, config: { providers: {}, routing: { workflowEnabled: true } } }), false);
  assert.equal(ext.routing.isAgyQuotaVisible({ clis: { agy: { installed: true } }, config: { providers: {}, routing: { workflowEnabled: false } } }), true);
  assert.equal(ext.routing.isAgyQuotaVisible({ clis: { agy: { installed: true } }, config: { providers: { agy: { kind: 'subscription', cli: 'agy', enabled: false } }, routing: { workflowEnabled: true } } }), false);
  assert.equal(ext.routing.isAgyQuotaVisible({ clis: { agy: { installed: false } }, config: { providers: { agy: { kind: 'subscription', cli: 'agy', enabled: true } }, routing: { workflowEnabled: false } } }), true);
  assert.equal(ext.routing.isAgyQuotaVisible({ clis: { agy: { installed: true } }, config: { providers: { agy: { kind: 'subscription', cli: 'agy', enabled: true } }, routing: { workflowEnabled: true } } }), true);

  const sampleProviders = [{ id: 'dsh', cli: 'dsh' }, { id: 'agy', cli: 'agy' }, { id: 'deepseek', cli: 'auto' }];
  assert.deepEqual(
    ext.routing.filterAddSlotProviders('direct', sampleProviders).map((p) => p.id),
    ['dsh', 'deepseek'],
  );
  assert.deepEqual(
    ext.routing.filterAddSlotProviders('plan', sampleProviders).map((p) => p.id),
    ['dsh', 'agy', 'deepseek'],
  );

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = JSON.parse(await readFile(join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay', `${lang}.json`), 'utf8'));
    const directHint = ext.routing.getSerialStageHint('direct', (k) => dict[k] || '');
    assert.match(directHint, /Antigravity/u, `${lang} directQueueHint must explain Antigravity exclusion`);
    assert.match(directHint, /Gemini \(Google AI Studio\)/u, `${lang} directQueueHint must guide users to Gemini (Google AI Studio)`);
    assert.match(dict.agyChannelInfoHint || '', /Antigravity/u, `${lang} agyChannelInfoHint must explain Antigravity boundaries`);
    assert.match(dict.agyChannelInfoHint || '', /Gemini \(Google AI Studio\)/u, `${lang} agyChannelInfoHint must guide users to Gemini (Google AI Studio)`);
  }
});

test('DSH routing.renderTopCards hides card when signed out or unavailable and renders when ok', () => {
  const mkExt = (dshQuota) =>
    createDshExtensions({
      uiState: { data: { dshQuota }, dshQuotaLoading: false, lang: 'en' },
      tr: (k) => k,
      esc: (s) => String(s ?? ''),
      idAttrs: (id) => `id="${id}"`,
      formatQueryTime: () => '12:00:00',
      formatMoney: (n, cur) => `${n} ${cur}`,
      renderRefreshButtonMarkup: ({ id }) => `<button id="${id}"></button>`,
      translateServerMessage: (_lang, m) => m || '',
    });

  assert.equal(mkExt(null).routing.renderTopCards(), '');
  assert.equal(mkExt({ ok: false, errorCode: 'not_signed_in' }).routing.renderTopCards(), '');
  assert.equal(mkExt({ ok: false, errorCode: 'service_unavailable' }).routing.renderTopCards(), '');

  const signedInHtml = mkExt({
    ok: true,
    signedIn: true,
    authMode: 'account',
    profile: { name: 'Demo', contact: 'demo@example.com' },
    wallets: [{ currency: 'CNY', total: 42.5, toppedUp: 42.5, granted: 0 }],
    fetchedAt: '2026-12-30T00:00:00.000Z',
  }).routing.renderTopCards();
  assert.match(signedInHtml, /dsh-quota-card/u);
  assert.match(signedInHtml, /42\.5 CNY/u);
});

test('DSH triggers extension keeps no manual Agent Teams toggle and documents mandatory auto-yield across all 6 locale tips', async () => {
  const ext = createDshExtensions({ uiState: {}, tr: (k) => k });
  assert.equal(ext.triggers?.renderModeCardExtra, undefined, 'DSH Agent Teams yield must be mandatory with no toggle switch');

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = JSON.parse(await readFile(join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay', `${lang}.json`), 'utf8'));
    assert.ok(dict.triggerModeKeywordsHint, `${lang} must define triggerModeKeywordsHint`);
    assert.ok(dict.triggerModeGlobalHint, `${lang} must define triggerModeGlobalHint`);
    assert.ok(dict.workflowToggleDescOn.startsWith('• ') && dict.workflowToggleDescOn.includes('\n• '), `${lang} workflowToggleDescOn should use concise bullet points`);
    assert.ok(dict.directQueueHint.startsWith('• ') && dict.directQueueHint.includes('\n• '), `${lang} directQueueHint should use concise bullet points`);
  }
});
