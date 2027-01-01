import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  classifyBalanceHost,
  hasConfiguredBalanceAuth,
  isProviderShownInQuotaCard,
  normalizeBalanceHostname,
} from '#core/shared/balance-support.mjs';
import { PROVIDER_TEMPLATES } from '#core/provider-templates.mjs';
import {
  PROVIDER_QUOTA_LAYOUT_RULES,
  computeProviderQuotaLayout,
} from '#core/shared/provider-quota-layout.mjs';
import {
  computeGrid2dDropIndex,
  computeVerticalDropIndex,
} from '#core/shared/drag-reorder.mjs';
import {
  MAX_PROVIDER_QUOTA_ORDER,
  VALID_QUOTA_CARD_IDS,
  applyVisibleProviderQuotaOrder,
  applyVisibleQuotaCardOrder,
  getDefaultQuotaCardOrder,
  normalizeProviderQuotaOrder,
  normalizeQuotaCardOrder,
  resolveProviderQuotaOrder,
  resolveQuotaCardOrder,
  validateProviderQuotaOrder,
  validateQuotaCardOrder,
  applyVisibleCliOrder,
  normalizeCliIdList,
  resolveCliDisplayOrder,
  validateCliIdList,
} from '#core/shared/quota-card-order.mjs';
import { SchedulerStore } from '#agy/store.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('default quota card ordering puts native host first and AGY above Colab on non-AGY hosts', () => {
  assert.deepEqual(getDefaultQuotaCardOrder(true), ['agy', 'opencode', 'providers', 'colab', 'host']);
  assert.deepEqual(getDefaultQuotaCardOrder(false), ['host', 'opencode', 'providers', 'agy', 'colab']);
  assert.deepEqual(resolveQuotaCardOrder([], true), ['agy', 'opencode', 'providers', 'colab', 'host']);
  assert.deepEqual(resolveQuotaCardOrder([], false), ['host', 'opencode', 'providers', 'agy', 'colab']);

  // Partial saved list appends missing cards in platform default order
  assert.deepEqual(resolveQuotaCardOrder(['colab', 'agy'], false), ['colab', 'agy', 'host', 'opencode', 'providers']);
  assert.equal(VALID_QUOTA_CARD_IDS.length, 5);
});

test('normalizeQuotaCardOrder and validateQuotaCardOrder sanitize and reject invalid inputs', () => {
  assert.deepEqual(normalizeQuotaCardOrder('bad'), []);
  assert.deepEqual(normalizeQuotaCardOrder(['agy', 'unknown', 'agy', '__proto__', 'colab']), ['agy', 'colab']);

  assert.deepEqual(validateQuotaCardOrder(['host', 'agy', 'colab']), ['host', 'agy', 'colab']);
  assert.throws(() => validateQuotaCardOrder('not-an-array'));
  assert.throws(() => validateQuotaCardOrder(['agy', 'agy']));
  assert.throws(() => validateQuotaCardOrder(['unknown']));
  assert.throws(() => validateQuotaCardOrder(['__proto__']));
  assert.throws(() => validateQuotaCardOrder(['host', 'agy', 'opencode', 'providers', 'colab', 'extra']));
});

test('applyVisibleQuotaCardOrder preserves hidden card slots when reordering visible cards', () => {
  // Non-AGY host: `host` and `opencode` hidden; user drags `colab` above `providers` and `agy`
  const next = applyVisibleQuotaCardOrder(
    [],
    ['colab', 'providers', 'agy'],
    false,
  );
  assert.deepEqual(next, ['host', 'opencode', 'colab', 'providers', 'agy']);

  // Move `agy` to the top among visible cards while keeping `host` at index 0
  const next2 = applyVisibleQuotaCardOrder(
    ['host', 'opencode', 'providers', 'agy', 'colab'],
    ['agy', 'providers', 'colab'],
    false,
  );
  assert.deepEqual(next2, ['host', 'opencode', 'agy', 'providers', 'colab']);
});

test('SchedulerStore persists quotaCardOrder across routing updates and backups', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-quota-order-'));
  try {
    const store = new SchedulerStore(dataDir);
    await store.init();
    assert.deepEqual(store.config.routing.quotaCardOrder, []);

    const customOrder = ['colab', 'providers', 'agy', 'opencode', 'host'];
    const updated = await store.updateRouting({ quotaCardOrder: customOrder });
    assert.deepEqual(updated.routing.quotaCardOrder, customOrder);

    await assert.rejects(() => store.updateRouting({ quotaCardOrder: ['bad'] }));
    await assert.rejects(() => store.updateRouting({ quotaCardOrder: ['agy', 'agy'] }));

    const backup = store.exportSafeConfig('3.6.0');
    assert.deepEqual(backup.config.routing.quotaCardOrder, customOrder);

    // Import legacy backup without quotaCardOrder -> defaults cleanly to []
    const legacyBackup = structuredClone(backup);
    delete legacyBackup.config.routing.quotaCardOrder;
    await store.importSafeConfig(legacyBackup, { currentPluginVersion: '3.6.0' });
    assert.deepEqual(store.config.routing.quotaCardOrder, []);

    // Re-import backup with customOrder
    await store.importSafeConfig(backup, { currentPluginVersion: '3.6.0' });
    assert.deepEqual(store.config.routing.quotaCardOrder, customOrder);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('routing.js and base.css wire sortable quota card stack and grip handle', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');

  assert.match(routingSrc, /class="quota-card-stack" data-quota-card-list="1"/u);
  assert.match(routingSrc, /class="quota-card-sortable" data-quota-card-id="\$\{esc\(item\.id\)\}" data-quota-card-idx="\$\{idx\}"/u);
  assert.match(routingSrc, /class="drag-handle quota-card-drag-handle" data-quota-card-drag-idx="\$\{idx\}"/u);
  assert.match(routingSrc, /panelRoot\.querySelectorAll\('\[data-quota-card-drag-idx\]'\)\.forEach/u);
  assert.match(routingSrc, /ev\.key !== 'ArrowUp' && ev\.key !== 'ArrowDown'/u);

  assert.match(baseCss, /\.ms-root \.quota-card-stack\s*\{/u);
  assert.match(baseCss, /\.ms-root \.quota-card-sortable\s*\{/u);
  assert.match(baseCss, /\.ms-root \.quota-card-sortable\.drop-before\s*\{/u);
  assert.match(baseCss, /\.ms-root \.quota-card-sortable\.drop-after\s*\{/u);
  assert.match(baseCss, /\.ms-root \.quota-card-content > \.card\s*\{/u);
});

test('Quotas and Routing are split into two dedicated tabs with empty-state guidance', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const agyHtml = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'index.html'), 'utf8');

  assert.match(routingSrc, /function renderQuotasTab\(\)/u);
  assert.match(routingSrc, /function renderRoutingTab\(\)/u);
  assert.match(routingSrc, /function bindQuotasTabEvents\(\)/u);
  assert.match(routingSrc, /function bindRoutingTabEvents\(\)/u);
  assert.match(routingSrc, /quotas-empty-card/u);
  assert.match(routingSrc, /tr\('quotasEmptyHint'\)/u);
  assert.match(routingSrc, /return \{ renderQuotasTab, renderRoutingTab, bindQuotasTabEvents, bindRoutingTabEvents \};/u);

  assert.match(controllerSrc, /data-tab="quotas"/u);
  assert.match(controllerSrc, /data-tab="routing"/u);
  assert.match(controllerSrc, /tab: hostBridge\.initialTab \|\| 'quotas'/u);
  assert.match(controllerSrc, /if \(uiState\.tab === 'quotas'\) nextHtml = routingTab\.renderQuotasTab\(\);/u);
  assert.match(controllerSrc, /else if \(uiState\.tab === 'routing'\) nextHtml = routingTab\.renderRoutingTab\(\);/u);

  assert.match(agyHtml, /data-tab="quotas"/u);
  assert.match(agyHtml, /data-tab="routing"/u);
  assert.match(agyHtml, /aria-labelledby="tab-quotas"/u);
});

test('normalizeProviderQuotaOrder and validateProviderQuotaOrder handle edge cases and 30 providers', () => {
  assert.deepEqual(normalizeProviderQuotaOrder('bad'), []);
  assert.deepEqual(
    normalizeProviderQuotaOrder([' alpha ', '', 'beta', 'alpha', '__proto__', 'constructor', 'prototype', 42, 'gamma']),
    ['alpha', 'beta', 'gamma'],
  );

  const overMax = Array.from({ length: MAX_PROVIDER_QUOTA_ORDER + 5 }, (_, i) => `p${i}`);
  assert.equal(normalizeProviderQuotaOrder(overMax).length, MAX_PROVIDER_QUOTA_ORDER);

  const thirty = Array.from({ length: 30 }, (_, i) => `provider-${i + 1}`);
  assert.equal(validateProviderQuotaOrder(thirty), null);
  assert.match(validateProviderQuotaOrder('not-an-array'), /array/u);
  assert.match(validateProviderQuotaOrder(overMax), /maximum/u);
  assert.match(validateProviderQuotaOrder(['ok', 123]), /non-empty strings/u);
  assert.match(validateProviderQuotaOrder(['ok', '   ']), /non-empty strings/u);
  assert.match(validateProviderQuotaOrder(['ok', '__proto__']), /forbidden/u);
  assert.match(validateProviderQuotaOrder(['ok', 'constructor']), /forbidden/u);
  assert.match(validateProviderQuotaOrder(['ok', 'prototype']), /forbidden/u);
  assert.match(validateProviderQuotaOrder(['dup', 'dup']), /duplicate/u);
});

test('resolveProviderQuotaOrder and applyVisibleProviderQuotaOrder preserve disabled slots and scale to 28 providers', () => {
  const providers = [
    { id: 'deepseek', name: 'DeepSeek' },
    { id: 'packycode', name: 'PackyCode' },
    { id: 'openrouter', name: 'OpenRouter' },
    { id: 'siliconflow', name: 'SiliconFlow' },
  ];

  // Saved order leads, newly added enabled providers append in original order, unknown IDs ignored
  assert.deepEqual(
    resolveProviderQuotaOrder(['openrouter', 'ghost', 'deepseek'], providers).map((p) => p.id),
    ['openrouter', 'deepseek', 'packycode', 'siliconflow'],
  );
  assert.deepEqual(
    resolveProviderQuotaOrder([], providers).map((p) => p.id),
    ['deepseek', 'packycode', 'openrouter', 'siliconflow'],
  );

  // Disabled provider `b` stays in its relative slot while visible `a`, `c`, `d` reorder
  assert.deepEqual(
    applyVisibleProviderQuotaOrder(['a', 'b', 'c', 'd'], ['d', 'a', 'c'], ['a', 'b', 'c', 'd']),
    ['d', 'b', 'a', 'c'],
  );

  // Deleted provider `ghost` is pruned when allProviderIds is provided
  assert.deepEqual(
    applyVisibleProviderQuotaOrder(['ghost', 'a', 'b', 'c'], ['c', 'a'], ['a', 'b', 'c']),
    ['c', 'b', 'a'],
  );

  // Newly visible provider `e` not in previous baseline appends cleanly
  assert.deepEqual(
    applyVisibleProviderQuotaOrder(['a', 'b'], ['e', 'a'], ['a', 'b', 'e']),
    ['e', 'b', 'a'],
  );

  // Scale check: 28 providers reordered cleanly
  const ids28 = Array.from({ length: 28 }, (_, i) => `prov-${String(i + 1).padStart(2, '0')}`);
  const moved28 = [...ids28];
  const [first] = moved28.splice(0, 1);
  moved28.splice(15, 0, first);
  assert.deepEqual(applyVisibleProviderQuotaOrder(ids28, moved28, ids28), moved28);
});

test('SchedulerStore persists CLI tab order & hidden list via updateRouting, validates input, and survives reload/backup', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-cli-display-prefs-'));
  try {
    const store = new SchedulerStore(dataDir);
    await store.init();
    assert.deepEqual(store.config.routing.cliOrder, []);
    assert.deepEqual(store.config.routing.hiddenClis, []);

    const updated = await store.updateRouting({ cliOrder: ['pi', 'codex', 'agy'], hiddenClis: ['colab'] });
    assert.deepEqual(updated.routing.cliOrder, ['pi', 'codex', 'agy']);
    assert.deepEqual(updated.routing.hiddenClis, ['colab']);

    await assert.rejects(() => store.updateRouting({ cliOrder: 'codex' }));
    await assert.rejects(() => store.updateRouting({ hiddenClis: ['agy', 'agy'] }));
    await assert.rejects(() => store.updateRouting({ hiddenClis: ['__proto__'] }));

    const reloaded = new SchedulerStore(dataDir);
    await reloaded.init();
    assert.deepEqual(reloaded.config.routing.cliOrder, ['pi', 'codex', 'agy']);
    assert.deepEqual(reloaded.config.routing.hiddenClis, ['colab']);

    const backup = reloaded.exportSafeConfig('9.9.9');
    assert.deepEqual(backup.config?.routing?.hiddenClis ?? backup.routing?.hiddenClis, ['colab']);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('SchedulerStore persists providerQuotaOrder, validates input, prunes deleted provider, and handles legacy backups', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ms-provider-quota-order-'));
  try {
    const store = new SchedulerStore(dataDir);
    await store.init();
    assert.deepEqual(store.config.routing.providerQuotaOrder, []);

    const p1 = await store.addProvider({
      name: 'Relay Alpha',
      baseUrl: 'https://alpha.example/v1',
      kind: 'payg',
      enabled: true,
    });
    const p2 = await store.addProvider({
      name: 'Relay Beta',
      baseUrl: 'https://beta.example/v1',
      kind: 'payg',
      enabled: true,
    });
    const p3 = await store.addProvider({
      name: 'Relay Gamma',
      baseUrl: 'https://gamma.example/v1',
      kind: 'payg',
      enabled: true,
    });

    const customOrder = [p3.id, p1.id, p2.id];
    const updated = await store.updateRouting({ providerQuotaOrder: customOrder });
    assert.deepEqual(updated.routing.providerQuotaOrder, customOrder);

    await assert.rejects(() => store.updateRouting({ providerQuotaOrder: 'bad' }));
    await assert.rejects(() => store.updateRouting({ providerQuotaOrder: [p1.id, p1.id] }));
    await assert.rejects(() => store.updateRouting({ providerQuotaOrder: ['__proto__'] }));

    // Reload from disk preserves providerQuotaOrder
    const reloaded = new SchedulerStore(dataDir);
    await reloaded.init();
    assert.deepEqual(reloaded.config.routing.providerQuotaOrder, customOrder);

    // Deleting a provider prunes it from providerQuotaOrder
    await reloaded.deleteProvider(p1.id);
    assert.deepEqual(reloaded.config.routing.providerQuotaOrder, [p3.id, p2.id]);

    // Legacy backup without providerQuotaOrder defaults cleanly to []
    const backup = reloaded.exportSafeConfig('3.6.0');
    assert.deepEqual(backup.config.routing.providerQuotaOrder, [p3.id, p2.id]);
    const legacyBackup = structuredClone(backup);
    delete legacyBackup.config.routing.providerQuotaOrder;
    await reloaded.importSafeConfig(legacyBackup, { currentPluginVersion: '3.6.0' });
    assert.deepEqual(reloaded.config.routing.providerQuotaOrder, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('routing.js, controller.js, and base.css wire 2D provider quota reordering and responsive grid', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');

  assert.match(routingSrc, /isProviderShownInQuotaCard\(p, q, \{ balanceAuth: bAuth \}\)/u);
  assert.match(routingSrc, /resolveProviderQuotaOrder\(config\.routing\?\.providerQuotaOrder, rawPaygProviders\)/u);
  assert.match(routingSrc, /applyVisibleProviderQuotaOrder\(/u);
  assert.match(routingSrc, /data-provider-quota-grid="1"/u);
  assert.match(routingSrc, /data-provider-quota-drag-idx="\$\{idx\}"/u);
  assert.match(routingSrc, /ev\.key !== 'ArrowLeft' && ev\.key !== 'ArrowRight' && ev\.key !== 'ArrowUp' && ev\.key !== 'ArrowDown'/u);
  assert.match(routingSrc, /keyEv\.key === 'Escape'/u);

  assert.match(controllerSrc, /data-provider-quota-drag-id=/u);
  assert.match(controllerSrc, /setProviderQuotaLayoutCleanup/u);
  assert.match(controllerSrc, /data-pq-search=/u);
  assert.match(controllerSrc, /data-pq-filter=/u);

  assert.match(routingSrc, /computeProviderQuotaLayout\(/u);
  assert.match(routingSrc, /data-provider-quota-toolbar="1"/u);
  assert.doesNotMatch(routingSrc, /packy-group-more-wrap|packy-quota-groups|balanceUsedOfTotal|providerQuotaMoreGroupsTitle/u);
  assert.match(routingSrc, /tr\('balanceRemaining', \{ val: formatMoney\(s\.remaining, s\.currency\) \}\)/u);
  assert.match(routingSrc, /ResizeObserver/u);

  assert.match(baseCss, /\.ms-root \.provider-quota-grid\[data-pq-cols\]\s*\{/u);
  assert.match(baseCss, /\.ms-root \.provider-quota-grid\[data-density="compact"\]\s*\{/u);
  assert.match(baseCss, /\.ms-root \.provider-quota-grid\[data-overflowing="1"\]\s*\{/u);
  assert.match(baseCss, /\.ms-root \.provider-quota-toolbar\s*\{/u);
  assert.match(baseCss, /\.ms-root \.provider-quota-item\.drop-before-inline\s*\{/u);
  assert.match(baseCss, /\.ms-root \.provider-quota-item\.drop-after-inline\s*\{/u);
  assert.doesNotMatch(baseCss, /\.packy-group-more-wrap|\.packy-quota-groups/u);
});

test('computeProviderQuotaLayout fills up to 4 balance-only tiles per row, horizontal-first, width-adaptive', () => {
  assert.equal(PROVIDER_QUOTA_LAYOUT_RULES.minCardWidth, 184);
  assert.equal(PROVIDER_QUOTA_LAYOUT_RULES.maxCols, 4);
  assert.equal('compactMaxVisibleTags' in PROVIDER_QUOTA_LAYOUT_RULES, false);

  // Zero & unknown-width guards
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 1000, itemCount: 0 }), {
    cols: 1,
    fitCols: 1,
    rows: 0,
    density: 'comfortable',
  });
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 0, itemCount: 5 }), {
    cols: null,
    fitCols: null,
    rows: null,
    density: 'comfortable',
  });

  // Physical column fit across container widths, capped at 4 per row
  assert.equal(computeProviderQuotaLayout({ containerWidth: 300, itemCount: 12 }).fitCols, 1);
  assert.equal(computeProviderQuotaLayout({ containerWidth: 400, itemCount: 12 }).fitCols, 2);
  assert.equal(computeProviderQuotaLayout({ containerWidth: 600, itemCount: 12 }).fitCols, 3);
  // ~826 CSS px console width (typical side panel) already fits 4 compact tiles
  assert.equal(computeProviderQuotaLayout({ containerWidth: 826, itemCount: 12 }).fitCols, 4);
  assert.equal(computeProviderQuotaLayout({ containerWidth: 2400, itemCount: 30 }).fitCols, 4);

  // Fewer than 4 => single horizontal row spanning the full width
  for (const n of [1, 2, 3]) {
    assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 826, itemCount: n }), {
      cols: n,
      fitCols: 4,
      rows: 1,
      density: 'comfortable',
    });
  }
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 826, itemCount: 4 }), {
    cols: 4,
    fitCols: 4,
    rows: 1,
    density: 'comfortable',
  });
  // More than 4 => rows of 4 (no orphan rebalancing to 3 columns)
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 826, itemCount: 5 }), {
    cols: 4,
    fitCols: 4,
    rows: 2,
    density: 'comfortable',
  });
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 826, itemCount: 9 }), {
    cols: 4,
    fitCols: 4,
    rows: 3,
    density: 'compact',
  });

  // Narrow sidebar: 3 items in 1 column => 3 rows => compact padding
  assert.deepEqual(computeProviderQuotaLayout({ containerWidth: 300, itemCount: 3 }), {
    cols: 1,
    fitCols: 1,
    rows: 3,
    density: 'compact',
  });
});

test('CLI display order & hidden list helpers normalize, validate, resolve, and keep hidden slots anchored', () => {
  assert.deepEqual(normalizeCliIdList(['codex', 'codex', ' agy ', 'BAD', '__proto__', 7, 'pi']), ['codex', 'agy', 'pi']);
  assert.deepEqual(normalizeCliIdList(null), []);
  assert.deepEqual(validateCliIdList(['agy', 'codex']), ['agy', 'codex']);
  assert.throws(() => validateCliIdList(['agy', 'agy']), /配置参数错误/u);
  assert.throws(() => validateCliIdList(['Agy']), /配置参数错误/u);
  assert.throws(() => validateCliIdList('agy'), /配置参数错误/u);

  const defaults = ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'];
  const present = ['claude', 'codex', 'agy', 'pi', 'dsh', 'opencode', 'colab'];
  // No saved order => platform default order
  assert.deepEqual(resolveCliDisplayOrder([], defaults, present), defaults);
  // Saved order first (ignores unknown ids), then unsaved ones in default order
  assert.deepEqual(resolveCliDisplayOrder(['pi', 'ghost', 'codex'], defaults, present), [
    'pi', 'codex', 'agy', 'colab', 'claude', 'opencode', 'dsh',
  ]);

  // Reorder visible subset while hidden 'colab' keeps its slot
  const full = ['agy', 'colab', 'codex', 'claude'];
  assert.deepEqual(applyVisibleCliOrder(full, ['claude', 'agy', 'codex']), ['claude', 'colab', 'agy', 'codex']);
});

test('isProviderShownInQuotaCard classifies all 33 built-in PROVIDER_TEMPLATES accurately', () => {
  const paygTemplates = PROVIDER_TEMPLATES.filter((t) => t.kind === 'payg');
  const shownIds = [];
  const hiddenIds = [];
  for (const tpl of paygTemplates) {
    const provider = {
      id: tpl.id,
      templateId: tpl.id,
      name: tpl.name,
      kind: tpl.kind,
      enabled: true,
      baseUrl: tpl.defaultBaseUrl,
      defaultBaseUrl: tpl.defaultBaseUrl,
    };
    if (isProviderShownInQuotaCard(provider, null)) {
      shownIds.push(tpl.id);
    } else {
      hiddenIds.push(tpl.id);
    }
  }

  assert.deepEqual(
    shownIds.sort(),
    [
      'deepseek',
      'kimi-coding',
      'kimi-coding-global',
      'minimax-token-plan',
      'minimax-token-plan-global',
      'moonshot',
      'moonshot-cn',
      'openrouter',
      'packycode',
    ],
  );
  assert.deepEqual(
    hiddenIds.sort(),
    [
      'claude',
      'gemini',
      'huggingface',
      'minimax',
      'minimax-global',
      'mistral',
      'model-studio-global',
      'nvidia',
      'openai',
      'opencode-zen',
      'qianfan',
      'qianfan-token-plan',
      'qwen',
      'qwen-coding',
      'qwen-coding-global',
      'xai',
      'xiaomi',
      'xiaomi-token-plan',
      'xiaomi-token-plan-global',
      'zhipu',
      'zhipu-coding',
      'zhipu-coding-global',
      'zhipu-global',
    ],
  );
  // Every single payg template must be accounted for
  assert.equal(shownIds.length + hiddenIds.length, paygTemplates.length);
  assert.equal(normalizeBalanceHostname('https://Generativelanguage.Googleapis.COM./v1beta/openai'), 'generativelanguage.googleapis.com');
  assert.equal(classifyBalanceHost('coding-intl.dashscope.aliyuncs.com').isOfficialNoBalanceHost, true);
});

test('isProviderShownInQuotaCard handles runtime unsupported relays, balanceAuth, sk-cp MiniMax, and actionable errors', () => {
  const gemini = { id: 'gemini', templateId: 'gemini', kind: 'payg', enabled: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
  const deepseek = { id: 'deepseek', templateId: 'deepseek', kind: 'payg', enabled: true, baseUrl: 'https://api.deepseek.com/v1' };
  const relay = { id: 'relay-1', templateId: '', kind: 'payg', enabled: true, baseUrl: 'https://relay.example.com/v1' };
  const customGemini = { id: 'custom-g', templateId: '', kind: 'payg', enabled: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
  const openaiOverRelay = { id: 'openai-relay', templateId: 'openai', kind: 'payg', enabled: true, baseUrl: 'https://relay.example.com/v1' };
  const standardMiniMax = { id: 'minimax', templateId: 'minimax', kind: 'payg', enabled: true, baseUrl: 'https://api.minimaxi.com/v1' };

  // Official no-balance host hidden before query, with no_key, and with unsupported
  assert.equal(isProviderShownInQuotaCard(gemini, null), false);
  assert.equal(isProviderShownInQuotaCard(gemini, { ok: false, supported: false, errorCode: 'no_key' }), false);
  assert.equal(isProviderShownInQuotaCard(gemini, { ok: false, supported: false, errorCode: 'unsupported' }), false);
  assert.equal(isProviderShownInQuotaCard(customGemini, null), false);

  // Custom relay shown before probe and for actionable states, hidden once confirmed unsupported
  assert.equal(isProviderShownInQuotaCard(relay, null), true);
  assert.equal(isProviderShownInQuotaCard(relay, { ok: false, supported: false, errorCode: 'no_key' }), true);
  assert.equal(isProviderShownInQuotaCard(relay, { ok: false, supported: true, errorCode: 'needs_system_token' }), true);
  assert.equal(isProviderShownInQuotaCard(relay, { ok: false, supported: true, errorCode: 'auth_failed' }), true);
  assert.equal(isProviderShownInQuotaCard(relay, { ok: false, supported: true, errorCode: 'query_failed' }), true);
  assert.equal(isProviderShownInQuotaCard(relay, { ok: false, supported: false, errorCode: 'unsupported' }), false);

  // Official preset overridden to a custom relay URL follows the actual URL host
  assert.equal(isProviderShownInQuotaCard(openaiOverRelay, null), true);
  assert.equal(isProviderShownInQuotaCard(openaiOverRelay, { ok: false, supported: false, errorCode: 'unsupported' }), false);

  // Standard MiniMax hidden by default, shown if a sk-cp- key actually returns a valid balance
  assert.equal(isProviderShownInQuotaCard(standardMiniMax, null), false);
  assert.equal(
    isProviderShownInQuotaCard(standardMiniMax, { ok: true, summary: { remaining: 80, remainingPercent: 80, currency: 'USD' } }),
    true,
  );

  // Console balanceAuth keeps provider visible (unless explicitly unsupported)
  assert.equal(hasConfiguredBalanceAuth({ configured: true }), true);
  assert.equal(hasConfiguredBalanceAuth({ hasToken: true, userId: '42' }), true);
  assert.equal(hasConfiguredBalanceAuth({ systemAccessToken: 'tok-123', userId: '42' }), true);
  assert.equal(hasConfiguredBalanceAuth({ hasToken: true, userId: '' }), false);
  assert.equal(isProviderShownInQuotaCard(gemini, null, { balanceAuth: { configured: true } }), true);
  assert.equal(isProviderShownInQuotaCard(deepseek, { ok: false, supported: false, errorCode: 'no_key' }), true);
});

test('renderQuotasTab omits unsupported API providers and hides the card entirely when none are balance-capable', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const start = routingSrc.indexOf('  function renderQuotasTab()');
  const end = routingSrc.indexOf('  function renderRoutingTab()', start);
  assert.ok(start >= 0 && end > start, 'renderQuotasTab bounds found');
  const fnSrc = routingSrc.slice(start, end);

  const runRender = (providers, providerQuotas, keys = {}) => {
    const uiState = {
      lang: 'en',
      providerQuotaFilter: 'all',
      providerQuotaSearch: '',
      providerQuotaLoading: false,
      quotaLoading: false,
      opencodeQuotaLoading: false,
      colabQuotaLoading: false,
      data: {
        clis: { agy: { installed: false }, colab: { installed: false } },
        agyQuota: null,
        opencodeQuota: null,
        colabQuota: null,
        providerQuotas,
        balanceAuth: {},
        keys,
        config: {
          providers,
          routing: { quotaCardOrder: [], providerQuotaOrder: [] },
          failover: { agyReservePercent: 5 },
          colabMonitor: { enabled: false },
        },
      },
    };
    const renderQuotasTab = new Function(
      'uiState', 'tr', 'esc', 'GRIP_ICON_SVG',
      'renderRefreshButtonMarkup', 'renderInfoTip', 'formatQueryTime', 'formatMoney', 'formatQuotaGroupName',
      'formatResetCountdownI18n', 'formatQuotaWindowI18n', 'clampPct', 'isUnifiedPackyProviderUi',
      'translateServerMessage', 'resolveQuotaCardOrder', 'resolveProviderQuotaOrder',
      'PROVIDER_QUOTA_LAYOUT_RULES', 'isProviderShownInQuotaCard',
      'isConfigLockedByActiveRun', 'renderRunningLockBanner',
      'idAttrs', 'domId', 'byId', 'qs', 'qsa', 'platformProfile', 'extensions', 'openExternalUrl', 'panelRoot',
      `${fnSrc}\nreturn renderQuotasTab;`,
    )(
      uiState,
      (k) => k,
      (s) => String(s ?? ''),
      '<svg/>',
      ({ id }) => `<button id="${id}"/>`,
      () => '',
      () => '',
      (v, c) => `${c || '$'}${v}`,
      (g) => g,
      () => '',
      (w) => w,
      (n) => Math.max(0, Math.min(100, Math.round(Number(n) || 0))),
      () => false,
      (_l, m) => m,
      () => ['host', 'opencode', 'providers', 'agy', 'colab'],
      (_order, list) => list,
      PROVIDER_QUOTA_LAYOUT_RULES,
      isProviderShownInQuotaCard,
      () => false,
      () => '',
      (n) => `id="${n}"`,
      (n) => n,
      () => null,
      () => null,
      () => [],
      { id: 'dsh', builtinProviderId: 'dsh' },
      {},
      () => {},
      null,
    );
    return renderQuotasTab();
  };

  // Mixed: DeepSeek (supported) + Gemini (official no-balance) + Relay (probed unsupported) -> only DeepSeek renders
  const mixedHtml = runRender(
    {
      deepseek: { id: 'deepseek', templateId: 'deepseek', name: 'DeepSeek', kind: 'payg', enabled: true, baseUrl: 'https://api.deepseek.com/v1' },
      gemini: { id: 'gemini', templateId: 'gemini', name: 'Gemini (Google AI Studio)', kind: 'payg', enabled: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      relayBad: { id: 'relayBad', templateId: '', name: 'NoBalance Relay', kind: 'payg', enabled: true, baseUrl: 'https://relay.example.com/v1' },
    },
    {
      deepseek: { ok: true, summary: { remaining: 132.84, currency: 'CNY' }, checkedAt: new Date().toISOString() },
      gemini: { ok: false, supported: false, errorCode: 'unsupported' },
      relayBad: { ok: false, supported: false, errorCode: 'unsupported' },
    },
    {
      deepseek: [{ id: 'k1', enabled: true }],
      gemini: [{ id: 'k2', enabled: true }],
      relayBad: [{ id: 'k3', enabled: true }],
    },
  );
  assert.match(mixedHtml, /data-provider-quota-id="deepseek"/u);
  assert.doesNotMatch(mixedHtml, /data-provider-quota-id="gemini"/u);
  assert.doesNotMatch(mixedHtml, /data-provider-quota-id="relayBad"/u);
  assert.doesNotMatch(mixedHtml, /balanceUnsupported/u);
  assert.match(mixedHtml, /<span class="badge badge-muted">1<\/span>/u);
  // Only 1 visible provider => no provider-quota drag handle
  assert.doesNotMatch(mixedHtml, /provider-quota-drag-handle/u);

  // All enabled PAYG providers unsupported => API Provider Balances card omitted, empty state shown
  const allUnsupportedHtml = runRender(
    {
      gemini: { id: 'gemini', templateId: 'gemini', name: 'Gemini', kind: 'payg', enabled: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      claude: { id: 'claude', templateId: 'claude', name: 'Claude', kind: 'payg', enabled: true, baseUrl: 'https://api.anthropic.com' },
    },
    {
      gemini: { ok: false, supported: false, errorCode: 'unsupported' },
    },
    {
      gemini: [{ id: 'k1', enabled: true }],
      claude: [{ id: 'k2', enabled: true }],
    },
  );
  assert.doesNotMatch(allUnsupportedHtml, /data-provider-quota-grid="1"/u);
  assert.match(allUnsupportedHtml, /id="quotas-empty-card"/u);
});

test('computeGrid2dDropIndex triggers symmetrically at short overlap distance on 2-card, 4-card, and multi-row grids', () => {
  const mkRect = (left, top, width, height) => ({
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
  });
  const mkGhost = (sourceRect, dx, dy = 0) => {
    const left = sourceRect.left + dx;
    const top = sourceRect.top + dy;
    return {
      left,
      right: left + sourceRect.width,
      top,
      bottom: top + sourceRect.height,
      width: sourceRect.width,
      height: sourceRect.height,
      centerX: left + sourceRect.width / 2,
      centerY: top + sourceRect.height / 2,
    };
  };

  // 2 wide tiles (480px each, gap 10px): threshX = min(480 * 0.25, 72) = 72
  const t0 = mkRect(0, 0, 480, 64);
  const t1 = mkRect(490, 0, 480, 64);
  const twoRow = [{ top: 0, bottom: 64, avgHeight: 64, items: [{ idx: 0, rect: t0 }, { idx: 1, rect: t1 }] }];

  // Small jitter stays idle
  assert.deepEqual(computeGrid2dDropIndex(twoRow, 0, mkGhost(t0, 40)), {
    insertIdx: 0,
    indicatorIdx: -1,
    indicatorSide: null,
  });
  assert.deepEqual(computeGrid2dDropIndex(twoRow, 1, mkGhost(t1, -40)), {
    insertIdx: 1,
    indicatorIdx: -1,
    indicatorSide: null,
  });

  // Left -> right triggers at dx = 82 (ghost right = 562 = 490 + 72)
  assert.deepEqual(computeGrid2dDropIndex(twoRow, 0, mkGhost(t0, 82)), {
    insertIdx: 1,
    indicatorIdx: 1,
    indicatorSide: 'after',
  });
  // Dragging left handle onto right card's left edge (dx = 490) stays at insertIdx 1
  assert.deepEqual(computeGrid2dDropIndex(twoRow, 0, mkGhost(t0, 490)), {
    insertIdx: 1,
    indicatorIdx: 1,
    indicatorSide: 'after',
  });
  // Symmetric right -> left triggers at dx = -82 (ghost left = 408 = 480 - 72)
  assert.deepEqual(computeGrid2dDropIndex(twoRow, 1, mkGhost(t1, -82)), {
    insertIdx: 0,
    indicatorIdx: 0,
    indicatorSide: 'before',
  });

  // 4 tiles (200px each, gap 10px): threshX = min(200 * 0.25, 72) = 50
  const fourRects = [0, 1, 2, 3].map((i) => mkRect(i * 210, 0, 200, 64));
  const fourRow = [{ top: 0, bottom: 64, avgHeight: 64, items: fourRects.map((rect, idx) => ({ idx, rect })) }];
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 0, mkGhost(fourRects[0], 60)), { insertIdx: 1, indicatorIdx: 1, indicatorSide: 'after' });
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 0, mkGhost(fourRects[0], 270)), { insertIdx: 2, indicatorIdx: 2, indicatorSide: 'after' });
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 0, mkGhost(fourRects[0], 480)), { insertIdx: 3, indicatorIdx: 3, indicatorSide: 'after' });
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 3, mkGhost(fourRects[3], -60)), { insertIdx: 2, indicatorIdx: 2, indicatorSide: 'before' });
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 3, mkGhost(fourRects[3], -270)), { insertIdx: 1, indicatorIdx: 1, indicatorSide: 'before' });
  assert.deepEqual(computeGrid2dDropIndex(fourRow, 3, mkGhost(fourRects[3], -480)), { insertIdx: 0, indicatorIdx: 0, indicatorSide: 'before' });

  // 2 rows (4 on row 0, 2 on row 1, gapY 10px, height 64px => threshY = 16)
  const r0 = [0, 1, 2, 3].map((i) => mkRect(i * 210, 0, 200, 64));
  const r1 = [0, 1].map((i) => mkRect(i * 210, 74, 200, 64));
  const grid2 = [
    { top: 0, bottom: 64, avgHeight: 64, items: r0.map((rect, idx) => ({ idx, rect })) },
    { top: 74, bottom: 138, avgHeight: 64, items: r1.map((rect, i) => ({ idx: 4 + i, rect })) },
  ];
  // Small vertical wobble during horizontal drag stays on row 0
  assert.deepEqual(computeGrid2dDropIndex(grid2, 0, mkGhost(r0[0], 270, 12)), { insertIdx: 2, indicatorIdx: 2, indicatorSide: 'after' });
  // Vertical cross-row move (row 0 col 1 -> row 1 col 1)
  assert.deepEqual(computeGrid2dDropIndex(grid2, 1, mkGhost(r0[1], 0, 74)), { insertIdx: 5, indicatorIdx: 5, indicatorSide: 'after' });
  // Diagonal move onto partial row clamps to last item on row 1 (idx 5)
  assert.deepEqual(computeGrid2dDropIndex(grid2, 0, mkGhost(r0[0], 630, 74)), { insertIdx: 5, indicatorIdx: 5, indicatorSide: 'after' });
  // Moving up from row 1 col 0 to row 0 col 0
  assert.deepEqual(computeGrid2dDropIndex(grid2, 4, mkGhost(r1[0], 0, -74)), { insertIdx: 0, indicatorIdx: 0, indicatorSide: 'before' });
});

test('computeVerticalDropIndex handles uniform and mixed-height vertical lists cleanly', () => {
  const mkRect = (top, height) => ({ top, bottom: top + height, height });

  // Mixed heights: 300px card 0, 60px card 1, 60px card 2 (gap 10px)
  const rects = [mkRect(0, 300), mkRect(310, 60), mkRect(380, 60)];
  // Dragging tall card 0 down just past 25% of card 1 (15px => ghostBottom 325 => ghostTop 25)
  assert.deepEqual(computeVerticalDropIndex(rects, 0, 25, 300), {
    insertIdx: 1,
    indicatorIdx: 1,
    indicatorSide: 'after',
  });
  // Dragging tall card 0 down to card 2
  assert.deepEqual(computeVerticalDropIndex(rects, 0, 95, 300), {
    insertIdx: 2,
    indicatorIdx: 2,
    indicatorSide: 'after',
  });
  // Dragging small card 2 up onto tall card 0 (thresh = min(75, 40) = 40 => ghostTop <= 260)
  assert.deepEqual(computeVerticalDropIndex(rects, 2, 260, 60), {
    insertIdx: 0,
    indicatorIdx: 0,
    indicatorSide: 'before',
  });
  // Small jitter inside card 2 stays idle
  assert.deepEqual(computeVerticalDropIndex(rects, 2, 370, 60), {
    insertIdx: 2,
    indicatorIdx: -1,
    indicatorSide: null,
  });
  // Guard: single item
  assert.deepEqual(computeVerticalDropIndex([mkRect(0, 60)], 0, 10, 60), {
    insertIdx: 0,
    indicatorIdx: -1,
    indicatorSide: null,
  });
});

test('controller.js, base.css, routing.js, clis.js, and keys.js wire drag ghost and overlap drop logic', async () => {
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const clisSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'clis.js'), 'utf8');
  const keysSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'keys.js'), 'utf8');

  assert.match(controllerSrc, /function createDragGhost\(/u);
  assert.match(controllerSrc, /ms-drag-ghost/u);
  assert.match(controllerSrc, /is-pointer-dragging/u);
  assert.match(controllerSrc, /createDragGhost,/u);

  assert.match(baseCss, /\.ms-root \.ms-drag-ghost\s*\{/u);
  assert.match(baseCss, /\.ms-root\.is-pointer-dragging/u);

  assert.match(routingSrc, /computeGrid2dDropIndex/u);
  assert.match(routingSrc, /computeVerticalDropIndex/u);
  assert.equal((routingSrc.match(/createDragGhost\(/g) || []).length, 4);
  assert.match(clisSrc, /computeVerticalDropIndex/u);
  assert.match(clisSrc, /createDragGhost\(/u);
  assert.match(keysSrc, /computeVerticalDropIndex/u);
  assert.match(keysSrc, /createDragGhost\(/u);
});
