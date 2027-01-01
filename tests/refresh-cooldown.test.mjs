import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COOLDOWN_RING_CIRCUMFERENCE,
  COOLDOWN_RING_RADIUS,
  REFRESH_COOLDOWN_MS,
  REFRESH_COOLDOWN_TICK_MS,
  computeRefreshButtonView,
  getCooldownRemainingMs,
  getCooldownRingState,
  renderCooldownRingSvg,
  renderRefreshIconSvg,
} from '#ui/refresh-cooldown.js';
import { resolveCliDisplayOrder } from '#core/shared/quota-card-order.mjs';
import { readUiAppSource, readUiStylesSource, readAgyLocaleDict } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('refresh-cooldown constants and timing helpers', () => {
  assert.equal(REFRESH_COOLDOWN_MS, 10_000);
  assert.equal(REFRESH_COOLDOWN_TICK_MS, 200);
  assert.equal(COOLDOWN_RING_RADIUS, 8);
  assert.equal(COOLDOWN_RING_CIRCUMFERENCE, Number((2 * Math.PI * 8).toFixed(4)));
  assert.equal(COOLDOWN_RING_CIRCUMFERENCE, 50.2655);

  assert.equal(getCooldownRemainingMs(0, 12345), 0);
  assert.equal(getCooldownRemainingMs(undefined, 12345), 0);
  assert.equal(getCooldownRemainingMs(5000, 2000), 3000);
  assert.equal(getCooldownRemainingMs(1000, 2000), 0);
});

test('getCooldownRingState clamps ratio, seconds, and dash offset', () => {
  const full = getCooldownRingState(REFRESH_COOLDOWN_MS);
  assert.equal(full.active, true);
  assert.equal(full.remainingMs, 10_000);
  assert.equal(full.ratio, 1);
  assert.equal(full.seconds, 10);
  assert.equal(full.circumference, COOLDOWN_RING_CIRCUMFERENCE);
  assert.equal(full.dashOffset, 0);

  const half = getCooldownRingState(5000);
  assert.equal(half.active, true);
  assert.equal(half.ratio, 0.5);
  assert.equal(half.seconds, 5);
  assert.equal(half.dashOffset, Number(((1 - 0.5) * COOLDOWN_RING_CIRCUMFERENCE).toFixed(2)));

  const tiny = getCooldownRingState(1);
  assert.equal(tiny.active, true);
  assert.equal(tiny.seconds, 1);
  assert.equal(tiny.ratio, 0.0001);

  const zero = getCooldownRingState(0);
  assert.equal(zero.active, false);
  assert.equal(zero.remainingMs, 0);
  assert.equal(zero.ratio, 0);
  assert.equal(zero.seconds, 0);
  assert.equal(zero.dashOffset, Number(COOLDOWN_RING_CIRCUMFERENCE.toFixed(2)));

  const over = getCooldownRingState(25_000);
  assert.equal(over.active, true);
  assert.equal(over.ratio, 1);
  assert.equal(over.seconds, 10);
  assert.equal(over.dashOffset, 0);

  const negative = getCooldownRingState(-500);
  assert.equal(negative.active, false);
  assert.equal(negative.remainingMs, 0);
  assert.equal(negative.ratio, 0);
  assert.equal(negative.seconds, 0);
});

test('renderRefreshIconSvg produces crisp spin-capable inline SVG', () => {
  const idle = renderRefreshIconSvg();
  assert.match(idle, /^<svg class="refresh-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">/u);
  assert.match(idle, /stroke="currentColor"/u);
  assert.match(idle, /<\/svg>$/u);
  assert.ok(!idle.includes('is-spinning'));

  const spinning = renderRefreshIconSvg({ spinning: true });
  assert.match(spinning, /^<svg class="refresh-icon is-spinning" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">/u);
  assert.match(spinning, /stroke="currentColor"/u);
});

test('renderCooldownRingSvg renders ring geometry, dash offset, and countdown number', () => {
  const svg = renderCooldownRingSvg(5000);
  assert.match(svg, /^<svg class="cooldown-ring" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">/u);
  assert.ok(svg.includes('<circle class="cooldown-ring-bg" cx="10" cy="10" r="8" />'));
  assert.ok(
    svg.includes(
      `<circle class="cooldown-ring-fg" cx="10" cy="10" r="8" transform="rotate(-90 10 10)" stroke-dasharray="${COOLDOWN_RING_CIRCUMFERENCE}" stroke-dashoffset="25.13" />`,
    ),
  );
  assert.ok(
    svg.includes('<text class="cooldown-ring-num" x="10" y="10" text-anchor="middle" dominant-baseline="central">5</text>'),
  );
  assert.match(svg, /<\/svg>$/u);
});

test('computeRefreshButtonView prioritizes loading, unavailable, cooling, then idle', () => {
  const base = { idleLabel: 'Refresh', loadingLabel: 'Refreshing...' };

  const loading = computeRefreshButtonView({ ...base, loading: true, unavailable: true, remainingMs: 5000 });
  assert.equal(loading.kind, 'loading');
  assert.equal(loading.disabled, true);
  assert.equal(loading.cooling, false);
  assert.equal(loading.ariaDisabled, false);
  assert.equal(loading.label, 'Refreshing...');
  assert.ok(loading.iconHtml.includes('refresh-icon is-spinning'));

  const unavailable = computeRefreshButtonView({ ...base, loading: false, unavailable: true, remainingMs: 5000 });
  assert.equal(unavailable.kind, 'unavailable');
  assert.equal(unavailable.disabled, true);
  assert.equal(unavailable.cooling, false);
  assert.equal(unavailable.ariaDisabled, false);
  assert.equal(unavailable.label, 'Refresh');
  assert.ok(unavailable.iconHtml.includes('class="refresh-icon"'));
  assert.ok(!unavailable.iconHtml.includes('is-spinning'));

  const cooling = computeRefreshButtonView({ ...base, loading: false, unavailable: false, remainingMs: 5000 });
  assert.equal(cooling.kind, 'cooling');
  assert.equal(cooling.dashOffset, Number(((1 - 0.5) * COOLDOWN_RING_CIRCUMFERENCE).toFixed(2)));
  assert.equal(cooling.seconds, 5);
  assert.equal(cooling.disabled, false, 'cooling buttons stay clickable so clicks can toast');
  assert.equal(cooling.cooling, true);
  assert.equal(cooling.ariaDisabled, true);
  assert.equal(cooling.label, 'Refresh');
  assert.ok(cooling.iconHtml.includes('cooldown-ring'));
  assert.ok(cooling.iconHtml.includes('>5</text>'));

  const idle = computeRefreshButtonView({ ...base, loading: false, unavailable: false, remainingMs: 0 });
  assert.equal(idle.kind, 'idle');
  assert.equal(idle.disabled, false);
  assert.equal(idle.cooling, false);
  assert.equal(idle.ariaDisabled, false);
  assert.equal(idle.label, 'Refresh');
  assert.ok(idle.iconHtml.includes('class="refresh-icon"'));
});

test('index.html wires the topbar refresh button and matches package version', async () => {
  const html = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'index.html'), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(html.includes(`id="plugin-version">v${pkg.version}<`));
  assert.ok(
    html.includes(
      '<button type="button" class="btn btn-ghost btn-sm btn-refresh" id="btn-refresh-all" data-refresh-key="all">刷新</button>',
    ),
  );
});

test('app.js wires refresh-cooldown helpers, 6 refresh buttons, unified cooldown, and full refresh', async () => {
  const app = await readUiAppSource();

  assert.match(
    app,
    /import\s*\{[^}]*REFRESH_COOLDOWN_MS[^}]*REFRESH_COOLDOWN_TICK_MS[^}]*computeRefreshButtonView[^}]*getCooldownRemainingMs[^}]*\}\s*from\s*['"]#ui\/refresh-cooldown\.js['"]/su,
  );

  assert.match(app, /allRefreshing:\s*false/u);
  assert.match(app, /refreshCooldowns:\s*\{\s*all:\s*0,\s*agy:\s*0,\s*opencode:\s*0,\s*colab:\s*0,\s*providers:\s*0,\s*logs:\s*0\s*\}/u);
  assert.match(app, /refreshCooldownTimer:\s*null/u);

  const configIds = [
    'btn-refresh-all',
    'btn-refresh-quota',
    'btn-refresh-opencode-quota',
    'btn-refresh-colab-quota',
    'btn-refresh-provider-quotas',
    'btn-check-pool-balance',
    'btn-refresh-logs',
  ];
  for (const id of configIds) {
    assert.ok(app.includes(`'${id}'`), `REFRESH_BTN_CONFIG missing ${id}`);
  }
  for (const key of ['topRefresh', 'refreshing', 'refreshQuota', 'refreshingQuota', 'queryBalance', 'queryingBalance']) {
    assert.ok(app.includes(`'${key}'`), `Missing i18n key wiring for '${key}'`);
  }

  for (const fn of [
    'getRefreshCooldownMs',
    'hasActiveRefreshCooldown',
    'stopRefreshCooldownTicker',
    'ensureRefreshCooldownTicker',
    'startRefreshCooldown',
    'renderRefreshButtonMarkup',
    'patchRefreshButtons',
    'collectEligibleQuotaTasks',
  ]) {
    assert.match(app, new RegExp(`function\\s+${fn}\\s*\\(`, 'u'), `Missing helper ${fn}`);
  }

  assert.match(app, /startRefreshCooldown\(keys,\s*durationMs\s*=\s*REFRESH_COOLDOWN_MS\)/u);
  assert.match(app, /Math\.max\(prevUntil,\s*untilMs\)/u);
  assert.match(app, /setInterval\([\s\S]*?REFRESH_COOLDOWN_TICK_MS\)/u);

  // 5 panel buttons rendered via helper with correct key/unavailable wiring
  assert.ok(
    app.includes("renderRefreshButtonMarkup({ id: 'btn-refresh-provider-quotas', key: 'providers' })"),
  );
  assert.ok(
    app.includes(
      "renderRefreshButtonMarkup({ id: 'btn-refresh-opencode-quota', key: 'opencode', unavailable: ocKeys.length === 0 })",
    ),
  );
  assert.ok(app.includes("renderRefreshButtonMarkup({ id: 'btn-refresh-quota', key: 'agy', unavailable: !agyInstalled })"));
  assert.ok(
    app.includes(
      "renderRefreshButtonMarkup({ id: 'btn-refresh-colab-quota', key: 'colab', unavailable: !colabInstalled })",
    ),
  );
  assert.ok(
    app.includes(
      "renderRefreshButtonMarkup({ id: 'btn-check-pool-balance', key: 'providers', unavailable: list.length === 0 })",
    ),
  );
  assert.ok(app.includes("renderRefreshButtonMarkup({ id: 'btn-refresh-logs', key: 'logs' })"));

  // Click cooldown guards toast instead of silently ignoring
  assert.match(app, /getRefreshCooldownMs\('agy'\)\s*>\s*0/u);
  assert.match(app, /getRefreshCooldownMs\('opencode'\)\s*>\s*0/u);
  assert.match(app, /getRefreshCooldownMs\('providers'\)\s*>\s*0/u);
  assert.match(app, /getRefreshCooldownMs\('logs'\)\s*>\s*0/u);
  assert.match(app, /getRefreshCooldownMs\('all'\)\s*>\s*0/u);
  assert.ok(app.includes("showToast(tr('toastRefreshCooldown'))"));

  // Logs cooldown only on manual clicks
  assert.match(app, /loadRecentLogs\s*=\s*async\s*\(\{\s*manual\s*=\s*false\s*\}\s*=\s*\{\}\s*\)/u);
  assert.match(app, /if\s*\(manual\)\s*startRefreshCooldown\('logs'\)/u);
  assert.match(app, /loadRecentLogs\(\{\s*manual:\s*true\s*\}\)/u);

  // Render markup includes data-refresh-state and patchRefreshButtons updates cooling SVG in place
  assert.match(app, /`data-refresh-state="\$\{view\.kind\}"`/u);
  assert.match(app, /if\s*\(view\.kind\s*===\s*'cooling'\s*&&\s*btn\.dataset\.refreshState\s*===\s*'cooling'\)/u);
  assert.match(app, /const fg = btn\.querySelector\('\.cooldown-ring-fg'\)/u);
  assert.match(app, /const num = btn\.querySelector\('\.cooldown-ring-num'\)/u);
  assert.match(app, /fg\.setAttribute\('stroke-dashoffset',\s*String\(view\.dashOffset\)\)/u);
  assert.match(app, /num\.textContent\s*=\s*String\(view\.seconds\)/u);
  assert.match(app, /if\s*\(btn\.dataset\.refreshSig\s*!==\s*sig\s*\|\|\s*btn\.dataset\.refreshState\s*!==\s*view\.kind\)/u);

  // Quota refresh helpers patch on suppressRender and gate cooldown on updated === true
  assert.match(app, /if\s*\(suppressRender\)\s*patchRefreshButtons\(\)/u);
  assert.match(app, /if\s*\(!stale\s*&&\s*updated\s*&&\s*forceRefresh\s*&&\s*startCooldownOnFinish\)\s*startRefreshCooldown\('providers'\)/u);
  assert.match(app, /if\s*\(!stale\s*&&\s*updated\s*&&\s*forceRefresh\s*&&\s*startCooldownOnFinish\)\s*startRefreshCooldown\('agy'\)/u);
  assert.match(app, /if\s*\(!stale\s*&&\s*updated\s*&&\s*forceRefresh\s*&&\s*startCooldownOnFinish\)\s*startRefreshCooldown\('opencode'\)/u);

  // Full refresh orchestrates state + eligible quota tasks with progressive per-card cooldowns
  assert.match(app, /function collectEligibleQuotaTasks\(\{\s*forceRefresh\s*=\s*false,\s*onTaskDone\s*=\s*null\s*\}\s*=\s*\{\}\)/u);
  assert.match(app, /collectEligibleQuotaTasks\(\{\s*forceRefresh:\s*false\s*\}\)/u);
  assert.match(app, /collectEligibleQuotaTasks\(\{\s*forceRefresh:\s*true,\s*onTaskDone:/u);
  assert.match(app, /const settled = await Promise\.allSettled\(tasks\)/u);
  assert.match(
    app,
    /succeededKeys\s*=\s*keys\.filter\(\(_,\s*i\)\s*=>\s*settled\[i\]\?\.status\s*===\s*'fulfilled'\s*&&\s*settled\[i\]\.value\s*===\s*true\)/u,
  );
  assert.match(app, /startRefreshCooldown\(\['all'\]\)/u);
  assert.match(app, /tr\('toastAllRefreshed'\)/u);
  assert.match(app, /tr\('toastStateRefreshed'\)/u);
  assert.match(app, /uiState\.allRefreshing\s*=\s*true;\s*patchRefreshButtons\(\);/u);
  assert.match(app, /uiState\.allRefreshing\s*=\s*false;\s*patchRefreshButtons\(\);/u);

  // Runs polling stateEpoch + runsReqSeq guard, editing-state polling start, and default Keys pool
  assert.match(app, /runsReqSeq:\s*0/u);
  assert.match(
    app,
    /function ensureActiveRunPolling\(\)[\s\S]*?const epoch = uiState\.stateEpoch;\s*const reqSeq = \+\+uiState\.runsReqSeq;[\s\S]*?const fresh = await callTool\('app_get_runs', \{\}\);[\s\S]*?if \(!uiState\.data \|\| epoch !== uiState\.stateEpoch \|\| reqSeq !== uiState\.runsReqSeq\) return;/u,
  );
  assert.match(
    app,
    /function setTab\([\s\S]*?const epoch = uiState\.stateEpoch;\s*const reqSeq = \+\+uiState\.runsReqSeq;[\s\S]*?callTool\('app_get_runs', \{\}\)[\s\S]*?if \(!uiState\.data \|\| epoch !== uiState\.stateEpoch \|\| reqSeq !== uiState\.runsReqSeq\) \{/u,
  );
  assert.match(
    app,
    /function setTab\([\s\S]*?else if \(uiState\.tab === 'runs'\) \{\s*uiState\.pendingRenderAfterEdit = true;\s*syncHeaderHealth\(\);\s*ensureActiveRunPolling\(\);\s*\}/u,
  );
  assert.match(app, /selectedKeyPool:\s*null/u);

  // Static chrome, render, cleanup, visibility wiring
  assert.ok(!app.includes("topRefreshBtn.textContent = tr('topRefresh')"));
  assert.match(app, /function syncStaticChrome[\s\S]*?patchRefreshButtons\(\);/u);
  assert.match(app, /function render\(\{[\s\S]*?patchRefreshButtons\(\);/u);
  assert.match(app, /const cleanupTimers = \(\) => \{[\s\S]*?stopRefreshCooldownTicker\(\);/u);
  assert.match(
    app,
    /visibilitychange[\s\S]*?stopRefreshCooldownTicker\(\)[\s\S]*?patchRefreshButtons\(\);\s*ensureRefreshCooldownTicker\(\);/u,
  );
});

test('styles.css defines refresh and cooldown ring styles with reduced-motion support', async () => {
  const css = await readUiStylesSource();
  for (const selector of [
    '.btn-refresh',
    '.btn.is-cooling',
    '.refresh-icon',
    '.refresh-icon.is-spinning',
    '@keyframes ms-spin',
    '.cooldown-ring',
    '.cooldown-ring-bg',
    '.cooldown-ring-fg',
    '.cooldown-ring-num',
    '@media (prefers-reduced-motion: reduce)',
  ]) {
    assert.ok(css.includes(selector), `styles.css missing ${selector}`);
  }
  assert.match(css, /\.btn\.is-cooling\s*\{[^}]*opacity:\s*0\.92;[^}]*cursor:\s*pointer;/su);
});

test('all 6 locales maintain key parity with the 3 refresh cooldown additions', async () => {
  const expected = {
    zh: {
      refreshing: '刷新中...',
      toastAllRefreshed: '状态与额度已刷新',
      toastRefreshCooldown: '正在冷却中，请稍后再刷新',
    },
    en: {
      refreshing: 'Refreshing...',
      toastAllRefreshed: 'State and quotas refreshed',
      toastRefreshCooldown: 'Cooling down — please wait before refreshing again',
    },
    ja: {
      refreshing: '更新中...',
      toastAllRefreshed: '状態とクォータを更新しました',
      toastRefreshCooldown: 'クールダウン中です。少し待ってから再更新してください',
    },
    ko: {
      refreshing: '새로고침 중...',
      toastAllRefreshed: '상태와 할당량이 새로고침되었습니다',
      toastRefreshCooldown: '쿨다운 중입니다. 잠시 후 다시 새로고침하세요',
    },
    ru: {
      refreshing: 'Обновление...',
      toastAllRefreshed: 'Состояние и квоты обновлены',
      toastRefreshCooldown: 'Идёт пауза — подождите перед повторным обновлением',
    },
    la: {
      refreshing: 'Reficiens...',
      toastAllRefreshed: 'Status et mensurae refectae',
      toastRefreshCooldown: 'In mora est — paulisper exspecta antequam iterum reficias',
    },
  };

    const base = await readAgyLocaleDict('zh');
  const baseKeys = Object.keys(base).sort();
  assert.ok(baseKeys.length >= 441, `zh.json must have at least 441 keys, got ${baseKeys.length}`);

  for (const [lang, additions] of Object.entries(expected)) {
    const dict = await readAgyLocaleDict(lang);
    const keys = Object.keys(dict).sort();
    assert.equal(keys.length, baseKeys.length, `${lang}.json key count must match zh.json`);
    assert.deepEqual(keys, baseKeys, `${lang}.json key parity mismatch`);
    for (const [k, v] of Object.entries(additions)) {
      assert.equal(dict[k], v, `${lang}.json["${k}"] mismatch`);
    }
  }
});

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `Could not find ${signature}`);
  const parenStart = source.indexOf('(', start);
  assert.ok(parenStart >= 0, `Could not find parameter list for ${signature}`);
  let pDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') pDepth += 1;
    else if (ch === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  assert.ok(parenEnd >= 0, `Unbalanced parameter list in ${signature}`);
  const braceStart = source.indexOf('{', parenEnd + 1);
  assert.ok(braceStart >= 0, `Could not find opening brace for ${signature}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`Unbalanced braces in ${signature}`);
}

test('fetchAgyQuota and fetchOpencodeQuota gate updated on ok === true while preserving failure snapshots', async () => {
  const app = await readUiAppSource();
  const agySrc = extractFunctionSource(app, 'async function fetchAgyQuota(');
  const ocSrc = extractFunctionSource(app, 'async function fetchOpencodeQuota(');
  const filterCooldownSrc = extractFunctionSource(app, 'function filterStaleIncomingCooldowns(');

  const makeHarness = (fnSrc, fnName, callImpl) => {
    const cooldownCalls = [];
    const toasts = [];
    let renders = 0;
    const uiState = {
      quotaLoading: false,
      opencodeQuotaLoading: false,
      data: {
        clis: { agy: { installed: true } },
        config: { providers: { oc: { id: 'oc', cli: 'opencode', enabled: true } } },
        agyQuota: null,
        opencodeQuota: null,
        cooldowns: {},
      },
    };
    const fn = new Function(
      'uiState',
      'callTool',
      'patchRefreshButtons',
      'canSafeBackgroundRender',
      'deferOrRenderForTabs',
      'render',
      'showToast',
      'tr',
      'startRefreshCooldown',
      `${filterCooldownSrc}; ${fnSrc}; return ${fnName};`,
    )(
      uiState,
      callImpl,
      () => {},
      () => true,
      () => { renders += 1; },
      () => { renders += 1; },
      (msg) => toasts.push(msg),
      (k) => k,
      (k) => cooldownCalls.push(k),
    );
    return { fn, uiState, cooldownCalls, toasts, getRenders: () => renders };
  };

  const agyFail = makeHarness(agySrc, 'fetchAgyQuota', async () => ({
    agyQuota: { ok: false, error: 'timeout' },
    cooldowns: { agy: { remainingMs: 5000 } },
  }));
  const agyFailRes = await agyFail.fn({ forceRefresh: true, silent: false });
  assert.equal(agyFailRes, false);
  assert.deepEqual(agyFail.uiState.data.agyQuota, { ok: false, error: 'timeout' });
  assert.deepEqual(agyFail.uiState.data.cooldowns, { agy: { remainingMs: 5000 } });
  assert.deepEqual(agyFail.cooldownCalls, []);
  assert.deepEqual(agyFail.toasts, ['toastQuotaChecked']);

  const agyOk = makeHarness(agySrc, 'fetchAgyQuota', async () => ({
    agyQuota: { ok: true, windows: [] },
  }));
  const agyOkRes = await agyOk.fn({ forceRefresh: true, silent: false });
  assert.equal(agyOkRes, true);
  assert.deepEqual(agyOk.cooldownCalls, ['agy']);
  assert.deepEqual(agyOk.toasts, ['toastQuotaRefreshed']);

  const ocFail = makeHarness(ocSrc, 'fetchOpencodeQuota', async () => ({
    opencodeQuota: { ok: false, error: 'auth' },
    cooldowns: { oc: { remainingMs: 3000 } },
  }));
  const ocFailRes = await ocFail.fn({ forceRefresh: true, silent: false });
  assert.equal(ocFailRes, false);
  assert.deepEqual(ocFail.uiState.data.opencodeQuota, { ok: false, error: 'auth' });
  assert.deepEqual(ocFail.uiState.data.cooldowns, { oc: { remainingMs: 3000 } });
  assert.deepEqual(ocFail.cooldownCalls, []);
  assert.deepEqual(ocFail.toasts, ['toastQuotaChecked']);

  const ocOk = makeHarness(ocSrc, 'fetchOpencodeQuota', async () => ({
    opencodeQuota: { ok: true, balance: 10 },
  }));
  const ocOkRes = await ocOk.fn({ forceRefresh: true, silent: false });
  assert.equal(ocOkRes, true);
  assert.deepEqual(ocOk.cooldownCalls, ['opencode']);
  assert.deepEqual(ocOk.toasts, ['toastOpencodeQuotaRefreshed']);
});

test('collectEligibleQuotaTasks skips cooling cards on forceRefresh only', async () => {
  const app = await readUiAppSource();
  const fnSrc = extractFunctionSource(app, 'function collectEligibleQuotaTasks(');

  const uiState = {
    data: {
      clis: { agy: { installed: true } },
      config: {
        providers: {
          oc: { id: 'oc', cli: 'opencode', kind: 'sub', enabled: true },
          openai: { id: 'openai', cli: 'codex', kind: 'payg', enabled: true },
        },
      },
      keys: {
        oc: [{ id: 'k1' }],
        openai: [{ id: 'k2' }],
      },
    },
  };
  const cooldowns = { agy: 5000, opencode: 0, providers: 2000 };
  const invoked = [];
  const collectEligibleQuotaTasks = new Function(
    'uiState',
    'extensions',
    'getRefreshCooldownMs',
    'fetchAgyQuota',
    'fetchOpencodeQuota',
    'fetchProviderQuotas',
    `${fnSrc}; return collectEligibleQuotaTasks;`,
  )(
    uiState,
    {},
    (k) => cooldowns[k] || 0,
    () => invoked.push('agy'),
    () => invoked.push('opencode'),
    () => invoked.push('providers'),
  );

  const forced = collectEligibleQuotaTasks({ forceRefresh: true });
  assert.deepEqual(forced.keys, ['opencode']);
  assert.deepEqual(invoked, ['opencode']);

  invoked.length = 0;
  const bg = collectEligibleQuotaTasks({ forceRefresh: false });
  assert.deepEqual(bg.keys, ['agy', 'opencode', 'providers']);
  assert.deepEqual(invoked, ['agy', 'opencode', 'providers']);
});

test('bumpStateEpoch increments both stateEpoch and runsReqSeq and all mutations use it', async () => {
  const app = await readUiAppSource();
  const bumpSrc = extractFunctionSource(app, 'function bumpStateEpoch(');

  // Ensure no direct stateEpoch increments remain outside bumpStateEpoch
  const directIncrements = app.match(/(?:\+\+uiState\.stateEpoch|uiState\.stateEpoch\+\+)/gu) || [];
  assert.equal(directIncrements.length, 1, 'only bumpStateEpoch should increment uiState.stateEpoch');

  const uiState = { stateEpoch: 0, runsReqSeq: 0 };
  const bumpStateEpoch = new Function('uiState', `${bumpSrc}; return bumpStateEpoch;`)(uiState);
  assert.equal(bumpStateEpoch(), 1);
  assert.equal(uiState.stateEpoch, 1);
  assert.equal(uiState.runsReqSeq, 1);
  assert.equal(bumpStateEpoch(), 2);
  assert.equal(uiState.stateEpoch, 2);
  assert.equal(uiState.runsReqSeq, 2);

  // Out-of-order setTab('runs') responses are discarded by shared runsReqSeq
  const setTabSrc = extractFunctionSource(app, 'function setTab(');
  const pending = [];
  let renderCount = 0;
  const tabUiState = {
    tab: 'routing',
    editingSlot: null,
    confirmUninstallCliId: null,
    pendingRenderAfterEdit: false,
    stateEpoch: 0,
    runsReqSeq: 0,
    data: { activeRun: null, activeRuns: [], runs: [{ id: 'initial' }], cooldowns: {} },
  };
  let panelAriaLabelledBy = null;
  const setTab = new Function(
    'uiState',
    'qsa',
    'domId',
    'panelRoot',
    'render',
    'callTool',
    'isEditingFormInput',
    'syncHeaderHealth',
    'ensureActiveRunPolling',
    'ensureColabDriveAuthPolling',
    'LOCKED_CONFIG_TABS',
    'getActiveRunsList',
    `${setTabSrc}; return setTab;`,
  )(
    tabUiState,
    () => [],
    (n) => n,
    { setAttribute: (k, v) => { if (k === 'aria-labelledby') panelAriaLabelledBy = v; } },
    () => { renderCount += 1; },
    () => new Promise((resolve) => pending.push(resolve)),
    () => false,
    () => {},
    () => {},
    () => {},
    new Set(['routing', 'providers', 'keys', 'backup']),
    (d = tabUiState.data) => (Array.isArray(d?.activeRuns) ? d.activeRuns.filter(Boolean) : d?.activeRun ? [d.activeRun] : []),
  );

  setTab('runs');
  assert.equal(panelAriaLabelledBy, 'tab-runs');
  setTab('runs');
  assert.equal(pending.length, 2);
  assert.equal(tabUiState.runsReqSeq, 2);
  // Newer response resolves first
  pending[1]({ activeRun: null, activeRuns: [], runs: [{ id: 'newer' }], cooldowns: {} });
  await Promise.resolve();
  assert.deepEqual(tabUiState.data.runs, [{ id: 'newer' }]);
  const rendersAfterNewer = renderCount;
  // Stale response resolves later and must be ignored
  pending[0]({ activeRun: null, activeRuns: [], runs: [{ id: 'stale' }], cooldowns: {} });
  await Promise.resolve();
  assert.deepEqual(tabUiState.data.runs, [{ id: 'newer' }]);
  assert.equal(renderCount, rendersAfterNewer);

  // Mutation via bumpStateEpoch invalidates an in-flight setTab('runs') request
  setTab('runs');
  assert.equal(pending.length, 3);
  new Function('uiState', `${bumpSrc}; bumpStateEpoch();`)(tabUiState);
  pending[2]({ activeRun: null, activeRuns: [], runs: [{ id: 'pre-mutation' }], cooldowns: {} });
  await Promise.resolve();
  assert.deepEqual(tabUiState.data.runs, [{ id: 'newer' }]);
});

test('bindModelCombos removes both pointerup and pointercancel window listeners', async () => {
  const app = await readUiAppSource();
  const comboSrc = extractFunctionSource(app, 'function bindModelCombos(');
  assert.match(comboSrc, /window\.removeEventListener\('pointerup',\s*clearPointerFlag\)/u);
  assert.match(comboSrc, /window\.removeEventListener\('pointercancel',\s*clearPointerFlag\)/u);
  assert.match(comboSrc, /const pickOption = \(val\) => \{\s*clearPointerFlag\(false\);/u);

  const winListeners = new Map();
  const fakeWindow = {
    innerHeight: 800,
    innerWidth: 1000,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  const makeEl = () => {
    const handlers = new Map();
    return {
      hidden: true,
      value: '',
      innerHTML: '',
      dataset: {},
      style: {},
      classList: { toggle() {}, remove() {}, add() {} },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!handlers.has(type)) handlers.set(type, []);
        handlers.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of handlers.get(type) || []) fn(ev);
      },
      dispatchEvent() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { top: 10, bottom: 30, left: 10, right: 100, width: 90 }; },
    };
  };
  const input = makeEl();
  const toggleBtn = makeEl();
  const menu = makeEl();
  const combo = {
    dataset: { providerId: 'openai' },
    querySelector(sel) {
      if (sel === 'input[type="text"]') return input;
      if (sel === '.model-combo-toggle') return toggleBtn;
      if (sel === '.model-combo-menu') return menu;
      return null;
    },
  };
  const root = {
    querySelectorAll(sel) {
      return sel === '[data-model-combo]' ? [combo] : [];
    },
  };

  const bindModelCombos = new Function(
    'window',
    'document',
    'panelRoot',
    'esc',
    'tr',
    'Event',
    `${comboSrc}; return bindModelCombos;`,
  )(
    fakeWindow,
    { addEventListener() {} },
    root,
    (v) => String(v ?? ''),
    (k) => k,
    class FakeEvent { constructor(type, opts) { this.type = type; this.opts = opts; } },
  );

  bindModelCombos(root);
  // Non-primary pointerdown (button !== 0) is ignored
  menu.dispatch('pointerdown', {
    button: 2,
    target: { closest: () => ({ dataset: { comboVal: 'gpt-5' } }) },
    preventDefault() {},
  });
  assert.equal(input.value, '');
  assert.equal(winListeners.get('pointerup')?.size || 0, 0);
  assert.equal(winListeners.get('pointercancel')?.size || 0, 0);

  // Primary pointerdown prevents blur and tracks pointerInMenu without selecting until click
  let prevented = false;
  menu.dispatch('pointerdown', {
    button: 0,
    target: { closest: () => ({ dataset: { comboVal: 'gpt-5' } }) },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(input.value, '');
  assert.equal(winListeners.get('pointerup')?.size || 0, 1);
  assert.equal(winListeners.get('pointercancel')?.size || 0, 1);

  // Delegated click selects cleanly and cleans up window listeners
  menu.dispatch('click', {
    target: { closest: () => ({ dataset: { comboVal: 'gpt-5' } }) },
    preventDefault() {},
  });
  assert.equal(input.value, 'gpt-5');
  assert.equal(winListeners.get('pointerup')?.size || 0, 0);
  assert.equal(winListeners.get('pointercancel')?.size || 0, 0);

  // Pointerdown outside option cleans up on pointercancel
  menu.dispatch('pointerdown', {
    button: 0,
    target: { closest: () => null },
    preventDefault() {},
  });
  assert.equal(winListeners.get('pointerup')?.size || 0, 1);
  assert.equal(winListeners.get('pointercancel')?.size || 0, 1);
  for (const fn of [...(winListeners.get('pointercancel') || [])]) fn();
  assert.equal(winListeners.get('pointerup')?.size || 0, 0);
  assert.equal(winListeners.get('pointercancel')?.size || 0, 0);
});

test('renderKeysTab uses __subscriptions__ synthetic ID to avoid colliding with custom subscriptions provider', async () => {
  const app = await readUiAppSource();
  const keysSrc = extractFunctionSource(app, 'function renderKeysTab(');
  assert.ok(keysSrc.includes("id: '__subscriptions__'"));
  assert.ok(keysSrc.includes("keyCapableProviders[0]?.id || '__subscriptions__'"));
  assert.ok(keysSrc.includes("if (uiState.selectedKeyPool === '__subscriptions__')"));
  assert.ok(!keysSrc.includes("'subscriptions'"));

  const uiState = {
    selectedKeyPool: 'subscriptions',
    showNewKeyForm: false,
    data: {
      config: {
        providers: {
          agy: { id: 'agy', name: 'Antigravity', kind: 'subscription', cli: 'agy', enabled: true },
          subscriptions: { id: 'subscriptions', name: 'Custom Sub Pool', kind: 'payg', cli: 'codex', enabled: true },
        },
      },
      keys: { subscriptions: [{ id: 'k1', label: 'Key 1', masked: 'sk-***', enabled: true, usage: {} }] },
      clis: { agy: { installed: true } },
      providerQuotas: {},
    },
  };
  const renderKeysTab = new Function(
    'uiState',
    'tr',
    'esc',
    'renderRefreshButtonMarkup',
    'formatQueryTime',
    'GRIP_ICON_SVG',
    'formatMoney',
    'isPackyRestrictedGroupUi',
    'isPackyProviderUi',
    'isUnifiedPackyProviderUi',
    'isPackyGroupRestrictedUi',
    'getPackyGroupRequiredCliUi',
    'getValidPackyGroups',
    'ensurePackyCatalogLoaded',
    'isConfigLockedByActiveRun',
    'renderRunningLockBanner',
    'idAttrs',
    'domId',
    'extensions',
    `${keysSrc}; return renderKeysTab;`,
  )(
    uiState,
    (k) => k,
    (v) => String(v ?? ''),
    () => '<button></button>',
    () => '',
    '<svg></svg>',
    (v) => `$${v}`,
    () => false,
    () => false,
    () => false,
    () => false,
    () => '',
    () => [],
    () => {},
    () => false,
    () => '',
    (n) => `id="${n}" data-id="${n}"`,
    (n) => n,
    {},
  );

  const html = renderKeysTab();
  assert.equal(uiState.selectedKeyPool, 'subscriptions');
  assert.ok(html.includes('data-select-key-pool="subscriptions"'));
  assert.ok(html.includes('data-select-key-pool="__subscriptions__"'));
  assert.ok(html.includes('Custom Sub Pool'));
  assert.ok(!html.includes('subSingleAccount'));
});

test('cancel-run handler checks res.cancelled before showing toastRunAborted', async () => {
  const app = await readUiAppSource();
  const marker = "panelRoot.querySelectorAll('[data-cancel-run]').forEach((btn) => {";
  const start = app.indexOf(marker);
  assert.ok(start >= 0, 'Missing [data-cancel-run] binding');
  const forEachStart = app.indexOf('.forEach(', start);
  let pDepth = 0;
  let end = -1;
  for (let i = app.indexOf('(', forEachStart); i < app.length; i++) {
    if (app[i] === '(') pDepth += 1;
    else if (app[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        end = app.indexOf(';', i) + 1;
        break;
      }
    }
  }
  assert.ok(end > start, 'Could not find end of [data-cancel-run] block');
  const snippet = app.slice(start, end);
  const filterCooldownSrc = extractFunctionSource(app, 'function filterStaleIncomingCooldowns(');

  assert.match(snippet, /if \(res\.cancelled === true\) \{\s*showToast\(tr\('toastRunAborted'\)\);\s*\} else \{\s*showToast\(res\.message \|\| tr\('actionFailed'\)\);\s*\}/u);

  const runCancel = async (res, freshRuns = { activeRun: null, activeRuns: [], runs: [{ id: 'after-cancel' }], cooldowns: {} }) => {
    const toasts = [];
    const calls = [];
    let renders = 0;
    let clearedTimer = null;
    let clickHandler = null;
    let cancellingDuringCall = null;
    const btn = {
      disabled: false,
      dataset: { cancelRun: 'run-1' },
      addEventListener(type, fn) {
        if (type === 'click') clickHandler = fn;
      },
    };
    const uiState = {
      tab: 'runs',
      stateEpoch: 0,
      runsReqSeq: 0,
      cancellingRun: false,
      activeRunTimer: 42,
      dragging: false,
      inFlightMutations: 0,
      pendingRenderAfterDrag: false,
      pendingRenderAfterEdit: false,
      data: { activeRun: { id: 'run-1' }, activeRuns: [{ id: 'run-1' }], runs: [], cooldowns: {} },
    };
    new Function(
      'panelRoot',
      'runMutation',
      'callTool',
      'uiState',
      'showToast',
      'tr',
      'render',
      'clearInterval',
      'isEditingFormInput',
      'syncHeaderHealth',
      'ensureActiveRunPolling',
      'LOCKED_CONFIG_TABS',
      'getActiveRunsList',
      'renderAfterMutation',
      `${filterCooldownSrc}; ${snippet}`,
    )(
      { querySelectorAll: () => [btn] },
      async (_b, fn) => {
        uiState.stateEpoch += 1;
        uiState.runsReqSeq += 1;
        return fn(uiState.stateEpoch);
      },
      async (tool) => {
        calls.push(tool);
        if (tool === 'app_cancel_run') {
          cancellingDuringCall = uiState.cancellingRun;
          return res;
        }
        return freshRuns;
      },
      uiState,
      (m) => toasts.push(m),
      (k) => k,
      () => { renders += 1; },
      (id) => { clearedTimer = id; },
      () => false,
      () => {},
      () => {},
      new Set(['routing', 'providers', 'keys', 'backup']),
      (d = uiState.data) => (Array.isArray(d?.activeRuns) ? d.activeRuns.filter(Boolean) : d?.activeRun ? [d.activeRun] : []),
      () => { renders += 1; },
    );
    await clickHandler();
    return { toasts, renders, uiState, calls, clearedTimer, cancellingDuringCall };
  };

  const aborted = await runCancel({ cancelled: true, activeRun: null, activeRuns: [] });
  assert.deepEqual(aborted.toasts, ['toastRunAborted']);
  assert.equal(aborted.renders, 2);
  assert.deepEqual(aborted.uiState.data.activeRuns, []);
  assert.equal(aborted.clearedTimer, 42);
  assert.equal(aborted.uiState.activeRunTimer, null);
  assert.equal(aborted.cancellingDuringCall, true);
  assert.equal(aborted.uiState.cancellingRun, false);
  assert.deepEqual(aborted.calls, ['app_cancel_run', 'app_get_runs']);
  assert.deepEqual(aborted.uiState.data.runs, [{ id: 'after-cancel' }]);

  const alreadyDone = await runCancel({ cancelled: false, message: 'Run already finished', activeRun: null, activeRuns: [] });
  assert.deepEqual(alreadyDone.toasts, ['Run already finished']);
  assert.equal(alreadyDone.renders, 2);

  const fallback = await runCancel({ cancelled: false, activeRun: null, activeRuns: [] });
  assert.deepEqual(fallback.toasts, ['actionFailed']);
  assert.equal(fallback.renders, 2);
});

test('fetchProviderQuotas, fetchAgyQuota, and fetchOpencodeQuota abort on stateEpoch change and check target ok flags', async () => {
  const app = await readUiAppSource();
  const pqSrc = extractFunctionSource(app, 'async function fetchProviderQuotas(');
  const agySrc = extractFunctionSource(app, 'async function fetchAgyQuota(');
  const ocSrc = extractFunctionSource(app, 'async function fetchOpencodeQuota(');
  const filterCooldownSrc = extractFunctionSource(app, 'function filterStaleIncomingCooldowns(');

  const makeHarness = (fnSrc, fnName, callImpl) => {
    const cooldownCalls = [];
    const toasts = [];
    let renders = 0;
    const uiState = {
      stateEpoch: 1,
      quotaLoading: false,
      opencodeQuotaLoading: false,
      providerQuotaLoading: false,
      data: {
        clis: { agy: { installed: true } },
        config: {
          providers: {
            oc: { id: 'oc', cli: 'opencode', enabled: true },
            openai: { id: 'openai', kind: 'payg', enabled: true },
          },
        },
        keys: { openai: [{ id: 'k1' }] },
        agyQuota: null,
        opencodeQuota: null,
        providerQuotas: { openai: { ok: true, old: true } },
        cooldowns: {},
      },
    };
    const fn = new Function(
      'uiState',
      'callTool',
      'patchRefreshButtons',
      'canSafeBackgroundRender',
      'deferOrRenderForTabs',
      'render',
      'showToast',
      'tr',
      'startRefreshCooldown',
      `${filterCooldownSrc}; ${fnSrc}; return ${fnName};`,
    )(
      uiState,
      (name, args) => callImpl(uiState, name, args),
      () => {},
      () => true,
      () => { renders += 1; },
      () => { renders += 1; },
      (msg) => toasts.push(msg),
      (k) => k,
      (k) => cooldownCalls.push(k),
    );
    return { fn, uiState, cooldownCalls, toasts, getRenders: () => renders };
  };

  // All-failed providerQuotas map returns false with no cooldown lock
  const pqAllFail = makeHarness(pqSrc, 'fetchProviderQuotas', async () => ({
    providerQuotas: { openai: { ok: false, error: 'boom' } },
  }));
  const pqFailRes = await pqAllFail.fn({ forceRefresh: true, silent: false });
  assert.equal(pqFailRes, false);
  assert.deepEqual(pqAllFail.cooldownCalls, []);
  assert.deepEqual(pqAllFail.toasts, ['toastQuotaChecked']);

  // Stale epoch aborts writes and cooldown for all 3 fetchers
  for (const [src, name, field, payload] of [
    [pqSrc, 'fetchProviderQuotas', 'providerQuotas', { providerQuotas: { openai: { ok: true } } }],
    [agySrc, 'fetchAgyQuota', 'agyQuota', { agyQuota: { ok: true } }],
    [ocSrc, 'fetchOpencodeQuota', 'opencodeQuota', { opencodeQuota: { ok: true } }],
  ]) {
    const h = makeHarness(src, name, async (state) => {
      state.stateEpoch += 1;
      return payload;
    });
    const before = h.uiState.data[field];
    const ok = await h.fn({ forceRefresh: true, silent: false });
    assert.equal(ok, false, `${name} must return false on stale epoch`);
    assert.deepEqual(h.uiState.data[field], before, `${name} must skip state write on stale epoch`);
    assert.deepEqual(h.cooldownCalls, [], `${name} must skip cooldown on stale epoch`);
    assert.deepEqual(h.toasts, [], `${name} must skip toast on stale epoch`);
  }
});

test('countEligibleStageModelsUi excludes http and gemini slots in implement stage only', async () => {
  const app = await readUiAppSource();
  const subSrc = extractFunctionSource(app, 'function resolveSubscriptionCliUi(');
  const fnSrc = extractFunctionSource(app, 'function countEligibleStageModelsUi(');
  const uiState = {
    data: {
      config: {
        providers: {
          openai: { id: 'openai', kind: 'payg', wireApi: 'chat', enabled: true },
          gemini: { id: 'gemini', kind: 'payg', wireApi: 'gemini', enabled: true },
          claude: { id: 'claude', kind: 'payg', wireApi: 'anthropic', enabled: true },
        },
        routing: {
          plan: [
            { id: 'p1', providerId: 'openai', runner: 'http', model: 'm1', enabled: true },
            { id: 'p2', providerId: 'gemini', runner: 'auto', model: 'g1', enabled: true },
            { id: 'p3', providerId: 'claude', runner: 'auto', model: 'c1', enabled: true },
          ],
          implement: [
            { id: 'i1', providerId: 'openai', runner: 'http', model: 'm1', enabled: true },
            { id: 'i2', providerId: 'gemini', runner: 'auto', model: 'g1', enabled: true },
            { id: 'i3', providerId: 'claude', runner: 'auto', model: 'c1', enabled: true },
          ],
        },
      },
    },
  };
  const countFn = new Function(
    'uiState',
    'FORBIDDEN_UI_OBJECT_KEYS',
    `${subSrc}\n${fnSrc}; return countEligibleStageModelsUi;`,
  )(uiState, new Set(['__proto__', 'constructor', 'prototype', 'toString']));

  assert.equal(countFn('plan', 'parallel'), 3);
  assert.equal(countFn('implement', 'parallel'), 1);
});

test('app.js tracks editingSlot by slotId, triggerMutating lock, selectedModelsDraft, log-viewer scroll id, and responsive aria-orientation', async () => {
  const app = await readUiAppSource();

  // editingSlot by slotId
  assert.match(app, /editingSlot:\s*null,\s*\/\/\s*\{\s*stage,\s*slotId\s*\}\s*\|\s*null/u);
  assert.ok(app.includes('uiState.editingSlot?.stage === stage && uiState.editingSlot?.slotId === slot.id'));
  assert.ok(app.includes('data-edit-slot="${stage}:${esc(slot.id)}"'));
  assert.ok(app.includes('data-save-slot-edit="${stage}:${esc(slot.id)}"'));
  assert.ok(app.includes('routing[stage]?.find((s) => s.id === slotId)'));

  // Shared triggerMutating lock
  assert.match(app, /triggerMutating:\s*false/u);
  assert.ok(!app.includes('triggerModeSwitching'));
  assert.match(app, /const setTriggerModeControlsDisabled = \(disabled\) =>/u);

  // selectedModelsDraft isolation and clears
  assert.match(app, /selectedModelsDraft:\s*\{\}/u);
  assert.ok(app.includes('uiState.selectedModelsDraft[current.id]'));
  assert.ok(app.includes('delete uiState.selectedModelsDraft[pid];'));
  assert.ok(app.includes('uiState.selectedModelsDraft = {};'));

  // log-viewer scroll persistence
  assert.ok(app.includes('<div class="log-viewer" data-scroll-id="log-viewer">'));

  // Responsive aria-orientation sync helper
  const syncSrc = extractFunctionSource(app, 'function syncRunsTaskListOrientation(');
  let orientation = 'vertical';
  let mediaListener = null;
  let removed = false;
  const listEl = {
    setAttribute(k, v) {
      if (k === 'aria-orientation') orientation = v;
    },
  };
  const fakeWindow = {
    matchMedia(query) {
      assert.equal(query, '(max-width: 680px)');
      return {
        matches: true,
        addEventListener(type, fn) {
          if (type === 'change') mediaListener = fn;
        },
        removeEventListener(type, fn) {
          if (type === 'change' && fn === mediaListener) removed = true;
        },
      };
    },
  };
  const runner = new Function(
    'window',
    'panelRoot',
    `let runsOrientationCleanup = null;
     ${extractFunctionSource(app, 'function cleanupRunsTaskListOrientation(')}
     ${syncSrc}
     return { syncRunsTaskListOrientation, cleanupRunsTaskListOrientation };`,
  )(fakeWindow, { querySelector: (sel) => (sel === '.runs-task-list' ? listEl : null) });

  runner.syncRunsTaskListOrientation();
  assert.equal(orientation, 'horizontal');
  assert.equal(typeof mediaListener, 'function');
  mediaListener({ matches: false });
  assert.equal(orientation, 'vertical');
  runner.cleanupRunsTaskListOrientation();
  assert.equal(removed, true);
});

test('saveRoutingLocked clears routingSaving before render and mode/concurrency handlers send minimal patches', async () => {
  const app = await readUiAppSource();
  const start = app.indexOf('const saveRoutingLocked = async (payload,');
  assert.ok(start >= 0, 'Missing saveRoutingLocked');
  const saveLockEnd = app.indexOf('  function renderQuotasTab()', start);
  assert.ok(saveLockEnd > start, 'Missing end of saveRoutingLocked');
  const saveLockSrc = app.slice(start, saveLockEnd);
  const handlersStart = app.indexOf("panelRoot.querySelectorAll('[data-stage-mode]')", saveLockEnd);
  const end = app.indexOf("panelRoot.querySelectorAll('[data-clear-cooldown]')", handlersStart);
  assert.ok(handlersStart > saveLockEnd && end > handlersStart, 'Missing routing mode/concurrency handlers');
  const snippet = `${saveLockSrc}\n${app.slice(handlersStart, end)}`;

  // saveRoutingLocked must clear routingSaving before render() on success
  const clearIdx = saveLockSrc.indexOf('uiState.routingSaving = false;');
  const renderIdx = saveLockSrc.indexOf('renderAfterMutation(');
  assert.ok(clearIdx > 0 && renderIdx > clearIdx, 'routingSaving must be cleared BEFORE render()');

  // Execute extracted handlers directly
  const calls = [];
  let routingSavingDuringRender = null;
  let renderedCount = 0;
  const makeSelect = (dataset, value) => {
    const listeners = {};
    return {
      dataset,
      value,
      disabled: false,
      isConnected: true,
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      async triggerChange(nextVal) {
        this.value = nextVal;
        await listeners.change({ currentTarget: this });
      },
    };
  };

  const planModeSel = makeSelect({ stageMode: 'plan' }, 'serial');
  const implModeSel = makeSelect({ stageMode: 'implement' }, 'serial');
  const planConcSel = makeSelect({ stageConcurrency: 'plan' }, '2');
  const implConcSel = makeSelect({ stageConcurrency: 'implement' }, '2');

  const uiState = {
    routingSaving: false,
    editingSlot: { stage: 'plan', slotId: 's1' },
    data: {
      config: {
        providers: {
          openai: { id: 'openai', kind: 'payg', wireApi: 'chat', enabled: true },
          claude: { id: 'claude', kind: 'payg', wireApi: 'anthropic', enabled: true },
          ds: { id: 'ds', kind: 'payg', wireApi: 'chat', enabled: true },
        },
        routing: {
          planMode: 'serial',
          implementMode: 'serial',
          maxParallel: 2,
          planConcurrency: 3,
          implementConcurrency: 2,
          plan: [
            { id: 'p1', providerId: 'openai', runner: 'auto', model: 'gpt-5', enabled: true },
            { id: 'p2', providerId: 'claude', runner: 'auto', model: 'sonnet', enabled: true },
            { id: 'p3', providerId: 'ds', runner: 'auto', model: 'ds-r1', enabled: true },
          ],
          implement: [
            { id: 'i1', providerId: 'openai', runner: 'auto', model: 'gpt-5', enabled: true },
            { id: 'i2', providerId: 'claude', runner: 'auto', model: 'sonnet', enabled: true },
          ],
        },
      },
    },
  };

  const countSrc = extractFunctionSource(app, 'function countEligibleStageModelsUi(');
  const normSrc = extractFunctionSource(app, 'function normalizeUiConcurrency(');

  new Function(
    'uiState',
    'panelRoot',
    'bumpStateEpoch',
    'callTool',
    'showToast',
    'tr',
    'render',
    'FORBIDDEN_UI_OBJECT_KEYS',
    'isConfigLockedByActiveRun',
    'isConfigLockedError',
    'syncActiveRunsAfterLockError',
    'renderAfterMutation',
    `${normSrc}\n${countSrc}\n${snippet}`,
  )(
    uiState,
    {
      querySelectorAll(sel) {
        if (sel === '[data-stage-mode]') return [planModeSel, implModeSel];
        if (sel === '[data-stage-concurrency]') return [planConcSel, implConcSel];
        return [planModeSel, implModeSel, planConcSel, implConcSel];
      },
    },
    () => {},
    async (name, args) => {
      calls.push({ name, args });
      return { config: uiState.data.config };
    },
    () => {},
    (k) => k,
    () => {
      renderedCount += 1;
      routingSavingDuringRender = uiState.routingSaving;
    },
    new Set(['__proto__', 'constructor', 'prototype', 'toString']),
    () => false,
    () => false,
    () => {},
    () => {
      renderedCount += 1;
      routingSavingDuringRender = uiState.routingSaving;
    },
  );

  // Plan mode change sends ONLY planMode + clamped planConcurrency (no implement fields, no slot arrays)
  await planModeSel.triggerChange('parallel');
  assert.equal(renderedCount, 1);
  assert.equal(routingSavingDuringRender, false, 'replacement selects must NOT be disabled during render()');
  assert.deepEqual(calls[0], {
    name: 'app_save_routing',
    args: { routing: { planMode: 'parallel', planConcurrency: 3 } },
  });

  // Implement concurrency change sends ONLY implementConcurrency
  await implConcSel.triggerChange('4');
  assert.deepEqual(calls[1], {
    name: 'app_save_routing',
    args: { routing: { implementConcurrency: 2 } },
  });

  // Plan concurrency change sends ONLY planConcurrency
  await planConcSel.triggerChange('3');
  assert.deepEqual(calls[2], {
    name: 'app_save_routing',
    args: { routing: { planConcurrency: 3 } },
  });

  // Implement mode change sends ONLY implementMode + clamped implementConcurrency
  await implModeSel.triggerChange('race');
  assert.deepEqual(calls[3], {
    name: 'app_save_routing',
    args: { routing: { implementMode: 'race', implementConcurrency: 2 } },
  });
});

test('countEligibleStageModelsUi skips model-less explicit http and codex slots', async () => {
  const app = await readUiAppSource();
  const subSrc = extractFunctionSource(app, 'function resolveSubscriptionCliUi(');
  const fnSrc = extractFunctionSource(app, 'function countEligibleStageModelsUi(');
  const uiState = {
    data: {
      config: {
        providers: {
          openai: { id: 'openai', kind: 'payg', wireApi: 'chat', defaultModel: '', enabled: true },
          codexProv: { id: 'codexProv', kind: 'payg', wireApi: 'chat', defaultModel: '  ', enabled: true },
          fallbackProv: { id: 'fallbackProv', kind: 'payg', wireApi: 'chat', defaultModel: 'gpt-5', enabled: true },
          claude: { id: 'claude', kind: 'payg', wireApi: 'anthropic', defaultModel: '', enabled: true },
        },
        routing: {
          plan: [
            { id: 'p1', providerId: 'openai', runner: 'http', model: '', enabled: true },
            { id: 'p2', providerId: 'codexProv', runner: 'codex', model: '   ', enabled: true },
            { id: 'p3', providerId: 'fallbackProv', runner: 'http', model: '', enabled: true },
            { id: 'p4', providerId: 'claude', runner: 'auto', model: '', enabled: true },
          ],
          implement: [
            { id: 'i1', providerId: 'codexProv', runner: 'codex', model: '', enabled: true },
            { id: 'i2', providerId: 'fallbackProv', runner: 'codex', model: '', enabled: true },
            { id: 'i3', providerId: 'claude', runner: 'auto', model: '', enabled: true },
          ],
        },
      },
    },
  };
  const countFn = new Function(
    'uiState',
    'FORBIDDEN_UI_OBJECT_KEYS',
    `${subSrc}\n${fnSrc}; return countEligibleStageModelsUi;`,
  )(uiState, new Set(['__proto__', 'constructor', 'prototype', 'toString']));

  assert.equal(countFn('plan', 'parallel'), 2, 'only fallbackProv (defaultModel) and auto claude qualify');
  assert.equal(countFn('implement', 'parallel'), 2, 'model-less codex is skipped; defaultModel codex & auto claude qualify');
});

test('epoch-invalidated quota finalizers still patch refresh buttons after clearing loading flags', async () => {
  const app = await readUiAppSource();
  for (const [sig, name, flag] of [
    ['async function fetchProviderQuotas(', 'fetchProviderQuotas', 'providerQuotaLoading'],
    ['async function fetchAgyQuota(', 'fetchAgyQuota', 'quotaLoading'],
    ['async function fetchOpencodeQuota(', 'fetchOpencodeQuota', 'opencodeQuotaLoading'],
  ]) {
    const fnSrc = extractFunctionSource(app, sig);
    let patchCalls = 0;
    let loadingAtPatch = null;
    let renders = 0;
    const uiState = {
      stateEpoch: 1,
      quotaLoading: false,
      opencodeQuotaLoading: false,
      providerQuotaLoading: false,
      data: {
        clis: { agy: { installed: true } },
        config: {
          providers: {
            oc: { id: 'oc', cli: 'opencode', enabled: true },
            openai: { id: 'openai', kind: 'payg', enabled: true },
          },
        },
        keys: { openai: [{ id: 'k1' }] },
        agyQuota: null,
        opencodeQuota: null,
        providerQuotas: {},
        cooldowns: {},
      },
    };
    const fn = new Function(
      'uiState',
      'callTool',
      'patchRefreshButtons',
      'canSafeBackgroundRender',
      'render',
      'showToast',
      'tr',
      'startRefreshCooldown',
      `${fnSrc}; return ${name};`,
    )(
      uiState,
      async () => {
        renders = 0; // Reset after initial loading render before epoch invalidation
        uiState.stateEpoch += 1;
        return { ok: true, agyQuota: { ok: true }, opencodeQuota: { ok: true }, providerQuotas: { openai: { ok: true } } };
      },
      () => {
        patchCalls += 1;
        loadingAtPatch = uiState[flag];
      },
      () => true,
      () => {
        renders += 1;
      },
      () => {},
      (k) => k,
      () => {},
    );
    const ok = await fn({ forceRefresh: true, silent: false, suppressRender: false });
    assert.equal(ok, false);
    assert.equal(renders, 0, `${name} must not render after stale epoch`);
    assert.equal(patchCalls, 1, `${name} must still call patchRefreshButtons() on stale epoch`);
    assert.equal(loadingAtPatch, false, `${name} must clear ${flag} before patching buttons`);
  }
});

test('keysReqSeq prevents delayed app_test_key from resurrecting keys removed by app_manage_keys delete', async () => {
  const app = await readUiAppSource();
  assert.match(app, /keysReqSeq:\s*0/u);

  const start = app.indexOf("panelRoot.querySelectorAll('[data-key-action]').forEach");
  assert.ok(start >= 0);
  const forEachStart = app.indexOf('.forEach(', start);
  assert.ok(forEachStart > start);
  let end = -1;
  let pDepth = 0;
  for (let i = app.indexOf('(', forEachStart); i < app.length; i++) {
    if (app[i] === '(') pDepth += 1;
    else if (app[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        end = app.indexOf(';', i) + 1;
        break;
      }
    }
  }
  assert.ok(end > start);
  const snippet = app.slice(start, end);

  const handlers = {};
  const makeBtn = (action, keyId) => ({
    dataset: { keyAction: action, keyId, enabled: 'true' },
    addEventListener(type, fn) {
      if (type === 'click') handlers[`${action}:${keyId}`] = fn;
    },
  });
  const testBtn = makeBtn('test', 'k1');
  const deleteBtn = makeBtn('delete', 'k1');

  let resolveTest;
  const uiState = {
    keysReqSeq: 0,
    selectedKeyPool: 'openai',
    data: {
      keys: { openai: [{ id: 'k1' }, { id: 'k2' }] },
      config: { providers: {} },
    },
  };
  let renders = 0;

  new Function('panelRoot', 'uiState', 'runMutation', 'callTool', 'showToast', 'tr', 'render', 'finishKeyPoolRender', 'translateServerMessage', snippet)(
    { querySelectorAll: () => [testBtn, deleteBtn] },
    uiState,
    async (_btn, fn) => fn(),
    (tool) => {
      if (tool === 'app_test_key') {
        return new Promise((resolve) => {
          resolveTest = resolve;
        });
      }
      if (tool === 'app_manage_keys') {
        return Promise.resolve({ keys: { openai: [{ id: 'k2' }] } });
      }
      throw new Error(`Unexpected tool ${tool}`);
    },
    () => {},
    (k) => k,
    () => {
      renders += 1;
    },
    () => {
      renders += 1;
      return true;
    },
    (_lang, msg) => msg,
  );

  // Start test first, then delete finishes first
  const testPromise = handlers['test:k1']();
  await handlers['delete:k1']();
  assert.deepEqual(uiState.data.keys.openai, [{ id: 'k2' }]);
  assert.equal(renders, 1);

  // Delayed test response contains stale deleted key k1 — must be ignored!
  resolveTest({
    ok: true,
    latencyMs: 42,
    keys: { openai: [{ id: 'k1' }, { id: 'k2' }] },
    config: { providers: { stale: true } },
  });
  await testPromise;
  assert.deepEqual(uiState.data.keys.openai, [{ id: 'k2' }], 'stale app_test_key must not resurrect deleted key');
  assert.deepEqual(uiState.data.config, { providers: {} }, 'stale app_test_key must not overwrite config');
  assert.equal(renders, 1, 'stale app_test_key must not trigger stale render');
});

test('isKeyUsableUi treats active future cooldownUntil as unusable even when status is healthy', async () => {
  const app = await readUiAppSource();
  const fnSrc = extractFunctionSource(app, 'function isKeyUsableUi(');
  const isKeyUsableUi = new Function(`${fnSrc}; return isKeyUsableUi;`)();
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const futureIso = new Date(now + 60_000).toISOString();
  const pastIso = new Date(now - 60_000).toISOString();

  assert.equal(isKeyUsableUi({ enabled: true, status: 'healthy', cooldownUntil: null }, now), true);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'healthy', cooldownUntil: futureIso }, now), false);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'healthy', cooldownUntil: now + 5000 }, now), false);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'healthy', cooldownUntil: pastIso }, now), true);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'healthy', cooldownUntil: 'invalid-date' }, now), false);
  assert.equal(isKeyUsableUi({ enabled: false, status: 'healthy', cooldownUntil: null }, now), false);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'exhausted', cooldownUntil: null }, now), false);
  assert.equal(isKeyUsableUi({ enabled: true, status: 'invalid', cooldownUntil: null }, now), false);
});

test('toSafeDomId is collision-free for punctuation and underscores', async () => {
  const app = await readUiAppSource();
  const fnSrc = extractFunctionSource(app, 'function toSafeDomId(');
  const toSafeDomId = new Function(`${fnSrc}; return toSafeDomId;`)();

  const abDot = toSafeDomId('a.b');
  const abUnderscore = toSafeDomId('a_b');
  const abEncoded = toSafeDomId('a_x2e_b');
  assert.notEqual(abDot, abUnderscore);
  assert.notEqual(abDot, abEncoded);
  assert.notEqual(abUnderscore, abEncoded);
  assert.match(abDot, /^[A-Za-z0-9_-]+$/u);
  assert.match(abUnderscore, /^[A-Za-z0-9_-]+$/u);
  assert.match(abEncoded, /^[A-Za-z0-9_-]+$/u);
});

test('main tabs wire stable id, aria-controls, and aria-labelledby updates in index.html and setTab', async () => {
  const html = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'index.html'), 'utf8');
  const tabs = ['quotas', 'routing', 'providers', 'keys', 'clis', 'triggers', 'backup', 'runs', 'language'];
  for (const tab of tabs) {
    assert.match(
      html,
      new RegExp(`id="tab-${tab}"[^>]*aria-controls="panel-root"[^>]*data-tab="${tab}"`, 'u'),
      `index.html missing id/aria-controls for tab "${tab}"`,
    );
  }
  assert.match(html, /id="panel-root"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-quotas"/u);

  const app = await readUiAppSource();
  const setTabSrc = extractFunctionSource(app, 'function setTab(');
  assert.ok(setTabSrc.includes("panelRoot.setAttribute('aria-labelledby', domId(`tab-${tabName}`));"));
});

test('cooldown tick optimization skips SVG markup generation unless transitioning state', async () => {
  const coolingNoSvg = computeRefreshButtonView({
    loading: false,
    unavailable: false,
    remainingMs: 4200,
    idleLabel: 'Refresh',
    loadingLabel: 'Refreshing...',
    includeIconHtml: false,
  });
  assert.equal(coolingNoSvg.kind, 'cooling');
  assert.equal(coolingNoSvg.seconds, 5);
  assert.equal(coolingNoSvg.circumference, COOLDOWN_RING_CIRCUMFERENCE);
  assert.equal(typeof coolingNoSvg.dashOffset, 'number');
  assert.equal('iconHtml' in coolingNoSvg, false);

  const app = await readUiAppSource();
  const patchSrc = extractFunctionSource(app, 'function patchRefreshButtons(');
  const iconViewSrc = extractFunctionSource(app, 'function renderRefreshViewIcon(');
  assert.ok(patchSrc.includes('includeIconHtml: false'));
  assert.ok(patchSrc.includes('renderRefreshViewIcon(view)'));
  assert.ok(iconViewSrc.includes('renderCooldownRingSvgFromState('));

  // Verify steady-state cooling tick never rewrites innerHTML
  let innerHtmlWrites = 0;
  let lastOffset = '';
  let lastText = '';
  const fg = { setAttribute: (k, v) => { if (k === 'stroke-dashoffset') lastOffset = v; } };
  const num = { set textContent(v) { lastText = v; } };
  const labelEl = { textContent: 'Refresh' };
  const btn = {
    id: 'btn-refresh-all',
    disabled: false,
    dataset: { refreshKey: 'all', refreshState: 'cooling', refreshSig: '' },
    classList: { toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    querySelector(sel) {
      if (sel === '.cooldown-ring-fg') return fg;
      if (sel === '.cooldown-ring-num') return num;
      if (sel === '.refresh-label') return labelEl;
      return null;
    },
    set innerHTML(_v) {
      innerHtmlWrites += 1;
    },
  };
  let renderIconCalls = 0;
  const patchFn = new Function(
    'disposed',
    'qsa',
    'REFRESH_BTN_CONFIG',
    'getRefreshButtonView',
    'renderRefreshViewIcon',
    'esc',
    `${patchSrc}; return patchRefreshButtons;`,
  )(
    false,
    () => [btn],
    { 'btn-refresh-all': { key: 'all' } },
    ({ includeIconHtml }) =>
      computeRefreshButtonView({
        loading: false,
        unavailable: false,
        remainingMs: 3200,
        idleLabel: 'Refresh',
        loadingLabel: 'Refreshing...',
        includeIconHtml,
      }),
    () => {
      renderIconCalls += 1;
      return '<svg />';
    },
    (s) => s,
  );
  patchFn(Date.now());
  assert.equal(innerHtmlWrites, 0, 'steady-state cooling tick must not replace innerHTML');
  assert.equal(renderIconCalls, 0, 'steady-state cooling tick must not build SVG markup');
  assert.equal(lastText, '4');
  assert.ok(lastOffset.length > 0);
});

test('active-run config lock banner and disabled controls across routing, providers, keys, backup', async () => {
  const app = await readUiAppSource();
  const css = await readUiStylesSource();

  assert.match(css, /\.running-lock-banner\s*\{/u);
  assert.match(css, /\.drag-handle:disabled\s*\{/u);
  assert.match(css, /\.picker-item:disabled\s*\{/u);
  assert.match(css, /\.file-pick-wrap input:disabled \+ label\s*\{/u);

  const getActiveSrc = extractFunctionSource(app, 'function getActiveRunsList(');
  const isLockedSrc = extractFunctionSource(app, 'function isConfigLockedByActiveRun(');
  const bannerSrc = extractFunctionSource(app, 'function renderRunningLockBanner(');
  const modelComboSrc = extractFunctionSource(app, 'function renderModelCombo(');
  const modelChecksSrc = extractFunctionSource(app, 'function renderModelCheckboxesHtml(');
  const modelFooterSrc = extractFunctionSource(app, 'function renderModelPickerFooterHtml(');
  const quotasSrc = extractFunctionSource(app, 'function renderQuotasTab(');
  const routingSrc = extractFunctionSource(app, 'function renderRoutingTab(');
  const providersSrc = extractFunctionSource(app, 'function renderProvidersTab(');
  const pickerItemsSrc = extractFunctionSource(app, 'function renderProviderPickerItemsHtml(');
  const pickerListSrc = extractFunctionSource(app, 'function renderProviderPickerList(');
  const addFormSrc = extractFunctionSource(app, 'function renderProviderAddForm(');
  const keysSrc = extractFunctionSource(app, 'function renderKeysTab(');
  const backupSrc = extractFunctionSource(app, 'function renderBackupTab(');

  const esc = (v) => String(v ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
  const tr = (k, vars) => (vars?.count !== undefined ? `${k}:${vars.count}` : k);
  const makeState = (activeRuns) => ({
    tab: 'routing',
    lang: 'en',
    selectedProvider: 'openai',
    selectedKeyPool: 'openai',
    providerPickerMode: null,
    providerPickerSearch: '',
    providerDraft: { templateId: 'custom', name: 'NewP', defaultBaseUrl: '', baseUrl: '', wireApi: 'chat', timeoutSec: 300 },
    modelSearch: '',
    selectedModelsDraft: {},
    editingSlot: { stage: 'plan', slotId: 'p1' },
    routingSaving: false,
    quotaLoading: false,
    opencodeQuotaLoading: false,
    providerQuotaLoading: false,
    packyCatalog: null,
    packyCatalogLoading: false,
    exportText: '{"ok":true}',
    importText: '',
    importFeedback: null,
    data: {
      pluginVersion: '1.3.0',
      activeRun: activeRuns[0] || null,
      activeRuns,
      clis: { agy: { installed: true }, codex: { installed: true } },
      agyQuota: null,
      opencodeQuota: null,
      providerQuotas: {},
      balanceAuth: {},
      cooldowns: { 'openai:gpt-5': { status: 'cooldown', remainingSec: 30 } },
      providerTemplates: [{ id: 'openai', name: 'OpenAI', group: 'O', defaultBaseUrl: 'https://api.openai.com/v1', wireApi: 'chat' }],
      wireApiOptions: [{ id: 'chat', label: 'Chat Completions' }],
      keys: {
        openai: [
          { id: 'k1', label: 'K1', masked: 'sk-1', enabled: true, status: 'healthy', successCount: 1, failCount: 0 },
          { id: 'k2', label: 'K2', masked: 'sk-2', enabled: true, status: 'healthy', successCount: 0, failCount: 0 },
        ],
      },
      config: {
        providers: {
          agy: { id: 'agy', name: 'Antigravity', kind: 'subscription', cli: 'agy', enabled: true, builtin: true, planSandbox: 'read-only', implementSandbox: 'workspace-write', timeoutSec: 300, fetchedModels: [], selectedModels: [] },
          openai: {
            id: 'openai',
            name: 'OpenAI',
            kind: 'payg',
            wireApi: 'chat',
            enabled: true,
            builtin: false,
            defaultModel: 'gpt-5',
            baseUrl: 'https://api.openai.com/v1',
            rotationMode: 'ordered',
            planSandbox: 'read-only',
            implementSandbox: 'workspace-write',
            timeoutSec: 300,
            fetchedModels: ['gpt-5', 'gpt-4.1'],
            selectedModels: ['gpt-5'],
          },
        },
        routing: {
          planMode: 'parallel',
          implementMode: 'serial',
          planConcurrency: 2,
          implementConcurrency: 2,
          maxParallel: 2,
          plan: [
            { id: 'p1', providerId: 'openai', model: 'gpt-5', label: 'OpenAI', enabled: true, runner: 'auto' },
            { id: 'p2', providerId: 'agy', model: '', label: 'Antigravity', enabled: true, runner: 'auto' },
          ],
          implement: [
            { id: 'i1', providerId: 'openai', model: 'gpt-5', label: 'OpenAI', enabled: true, runner: 'auto' },
          ],
        },
        failover: {
          agyReservePercent: 5,
          agyUsageCacheSec: 120,
          rateLimitCooldownSec: 60,
          networkCooldownSec: 30,
          maxProviderSwitches: 5,
          maxKeyRetriesPerProvider: 3,
        },
      },
    },
  });

  const buildRenderers = (uiState) =>
    new Function(
      'uiState', 'tr', 'esc', 'FALLBACK_VERSION', 'GRIP_ICON_SVG', 'FORBIDDEN_UI_OBJECT_KEYS',
      'renderRefreshButtonMarkup', 'renderInfoTip', 'formatQueryTime', 'formatMoney', 'formatQuotaGroupName',
      'formatResetCountdownI18n', 'formatQuotaWindowI18n', 'clampPct', 'getHtmlLang',
      'providerDisplayName', 'runnerDisplayName', 'effortDisplayName', 'effortBadgeLabel',
      'renderEffortOptions', 'formatSlotDisplayTitle', 'getSlotStatusBadge',
      'isPackyProviderUi', 'isUnifiedPackyProviderUi', 'isPackyGroupRestrictedUi', 'isPackyRestrictedGroupUi', 'getPackyGroupUi', 'getPackyRequiredCliUi', 'getPackyGroupRequiredCliUi', 'getConfiguredPackyGroupsUi', 'ensurePackyCatalogLoaded',
      'providerUsesClaudeFlagsUi', 'providerUsesSandboxUi', 'isRunnerOptionDisabledUi',
      'isPackyConsoleUrlUi', 'isDuplicateProviderName', 'renderWireOptions',
      'countEligibleStageModelsUi', 'normalizeUiConcurrency', 'translateServerMessage', 'getValidPackyGroups',
      'evaluateScenarioPresetCompatibility', 'resolveQuotaCardOrder', 'applyVisibleQuotaCardOrder',
      'resolveProviderQuotaOrder', 'applyVisibleProviderQuotaOrder',
      'PROVIDER_QUOTA_LAYOUT_RULES', 'computeProviderQuotaLayout', 'isProviderShownInQuotaCard',
      'idAttrs', 'domId', 'byId', 'qs', 'qsa', 'platformProfile', 'extensions', 'openExternalUrl', 'panelRoot',
      `${getActiveSrc}\n${isLockedSrc}\n${bannerSrc}\n${modelComboSrc}\n${modelChecksSrc}\n${modelFooterSrc}\n${pickerItemsSrc}\n${pickerListSrc}\n${addFormSrc}\n${quotasSrc}\n${routingSrc}\n${providersSrc}\n${keysSrc}\n${backupSrc}
       return { isConfigLockedByActiveRun, renderRunningLockBanner, renderQuotasTab, renderRoutingTab, renderProvidersTab, renderKeysTab, renderBackupTab };`,
    )(
      uiState, tr, esc, '1.3.0', '<svg></svg>', new Set(['__proto__', 'constructor', 'prototype', 'toString']),
      ({ id }) => `<button type="button" id="${id}">refresh</button>`,
      () => '',
      () => '', (v) => `$${v}`, (s) => s, () => '', (w) => w, (n) => Number(n) || 0, () => 'en',
      (id) => uiState.data.config.providers[id]?.name || id, (r) => r, (e) => e, (e) => e, () => '',
      (s) => s.label,
      (slot) => (slot.providerId === 'openai' ? '<button type="button" data-clear-cooldown="openai">clear</button>' : ''),
      () => false, () => false, () => false, () => false, () => '', () => '', () => '', () => [], () => {}, () => false, () => true, () => false, () => false, () => false, () => '<option value="chat">Chat</option>',
      () => 2, (n) => Number(n) || 2, (_l, m) => m, () => [],
      () => ({ status: 'ok', hasRoutingOverride: false, missingPlanModels: [], missingImplementModels: [], modeDowngrades: [], httpOnlyPlanWarning: false, modelDrift: false, authoredModels: [], currentModels: [], reasons: [] }),
      () => ['agy', 'opencode', 'providers', 'colab', 'host'],
      (_cur, next) => next,
      (_order, list) => list,
      (_cur, next) => next,
      { minCardWidth: 228, maxCols: 5, comfortableGap: 10, compactGap: 8, comfortableMaxRows: 2, balanceMaxRows: 3, compactMaxVisibleTags: 2 },
      () => ({ cols: 2, fitCols: 2, rows: 1, density: 'comfortable', capTags: false }),
      () => true,
      (n) => `id="${n}" data-id="${n}"`, (n) => n, () => null, () => null, () => [],
      { id: 'agy', builtinProviderId: 'agy', cliDisplayOrder: ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh'] },
      {}, () => {}, null,
    );

  // Locked state (2 active runs)
  const lockedState = makeState([{ id: 'r1' }, { id: 'r2' }]);
  const locked = buildRenderers(lockedState);
  assert.equal(locked.isConfigLockedByActiveRun(), true);
  assert.ok(locked.renderRunningLockBanner().includes('class="running-lock-banner" role="status"'));
  assert.ok(locked.renderRunningLockBanner().includes('runningLockBanner:2'));
  assert.ok(locked.renderRunningLockBanner().includes('data-goto-tab="runs"'));

  const routingHtml = locked.renderRoutingTab();
  assert.ok(routingHtml.includes('class="running-lock-banner"'));
  assert.match(routingHtml, /data-stage-mode="plan"[^>]*disabled/u);
  assert.match(routingHtml, /data-stage-concurrency="plan"[^>]*disabled/u);
  assert.match(routingHtml, /class="drag-handle"[^>]*disabled/u);
  assert.match(routingHtml, /data-edit-slot="plan:p1"[^>]*disabled/u);
  assert.match(routingHtml, /data-toggle-slot="plan:0"[^>]*disabled/u);
  assert.match(routingHtml, /data-del-slot="plan:0"[^>]*disabled/u);
  assert.match(routingHtml, /class="add-slot-provider"[^>]*disabled/u);
  assert.match(routingHtml, /data-add-slot-btn="plan"[^>]*disabled/u);
  assert.match(routingHtml, /id="fo-reserve"[^>]*disabled/u);
  assert.match(routingHtml, /id="btn-save-failover"[^>]*disabled/u);
  // Inline edit must not stay open while locked
  assert.ok(!routingHtml.includes('data-save-slot-edit="plan:p1"'));
  // Read/recovery actions remain enabled across Quotas & Routing tabs
  const quotasHtml = locked.renderQuotasTab();
  assert.ok(quotasHtml.includes('class="running-lock-banner"'));
  assert.match(quotasHtml, /class="drag-handle quota-card-drag-handle"[^>]*disabled/u);
  assert.match(quotasHtml, /id="btn-refresh-quota"(?![^>]*disabled)/u);
  assert.match(quotasHtml, /id="btn-refresh-provider-quotas"(?![^>]*disabled)/u);
  assert.match(routingHtml, /data-clear-cooldown="openai"(?![^>]*disabled)/u);

  const providersHtml = locked.renderProvidersTab();
  assert.ok(providersHtml.includes('class="running-lock-banner"'));
  assert.match(providersHtml, /id="btn-open-add-provider"[^>]*disabled/u);
  assert.match(providersHtml, /id="prov-name"[^>]*disabled/u);
  assert.match(providersHtml, /id="btn-save-provider"[^>]*disabled/u);
  assert.match(providersHtml, /id="btn-delete-provider"[^>]*disabled/u);
  assert.match(providersHtml, /class="chk-model"[^>]*disabled/u);
  assert.match(providersHtml, /id="btn-save-selected-models"[^>]*disabled/u);
  assert.match(providersHtml, /id="btn-fetch-models"(?![^>]*disabled)/u);

  lockedState.providerPickerMode = 'list';
  const pickerHtml = locked.renderProvidersTab();
  assert.ok(pickerHtml.includes('class="running-lock-banner"'));
  assert.match(pickerHtml, /id="btn-pick-custom"[^>]*disabled/u);
  assert.match(pickerHtml, /data-pick-template="openai"[^>]*disabled/u);

  lockedState.providerPickerMode = 'form';
  const formHtml = locked.renderProvidersTab();
  assert.ok(formHtml.includes('class="running-lock-banner"'));
  assert.match(formHtml, /id="add-prov-name"[^>]*disabled/u);
  assert.match(formHtml, /id="btn-confirm-add-provider"[^>]*disabled/u);

  const keysHtml = locked.renderKeysTab();
  assert.ok(keysHtml.includes('class="running-lock-banner"'));
  assert.match(keysHtml, /id="new-key-label"[^>]*disabled/u);
  assert.match(keysHtml, /id="new-key-secret"[^>]*disabled/u);
  assert.match(keysHtml, /id="btn-add-key"[^>]*disabled/u);
  assert.match(keysHtml, /id="bulk-keys-text"[^>]*disabled/u);
  assert.match(keysHtml, /id="btn-bulk-import"[^>]*disabled/u);
  assert.match(keysHtml, /data-set-rotation="ordered"[^>]*disabled/u);
  assert.match(keysHtml, /class="drag-handle key-drag-handle"[^>]*disabled/u);
  assert.match(keysHtml, /data-key-action="move_up"[^>]*disabled/u);
  assert.match(keysHtml, /data-key-action="move_down"[^>]*disabled/u);
  assert.match(keysHtml, /data-key-action="toggle"[^>]*disabled/u);
  assert.match(keysHtml, /data-key-action="reset"[^>]*disabled/u);
  assert.match(keysHtml, /data-key-action="delete"[^>]*disabled/u);
  // Test key and balance refresh stay enabled
  assert.match(keysHtml, /data-key-action="test"[^>]*>(?!disabled)/u);
  assert.ok(!/data-key-action="test"[^>]*disabled/u.test(keysHtml));
  assert.match(keysHtml, /id="btn-check-pool-balance"(?![^>]*disabled)/u);

  const backupHtml = locked.renderBackupTab();
  assert.ok(backupHtml.includes('class="running-lock-banner"'));
  assert.match(backupHtml, /id="import-file-input"[^>]*disabled/u);
  assert.match(backupHtml, /id="import-json-box"[^>]*disabled/u);
  assert.match(backupHtml, /id="btn-import-cfg"[^>]*disabled/u);
  // Export controls stay enabled
  assert.match(backupHtml, /id="btn-export-cfg"(?![^>]*disabled)/u);
  assert.match(backupHtml, /id="btn-copy-export"(?![^>]*disabled)/u);
  assert.match(backupHtml, /id="btn-download-export"(?![^>]*disabled)/u);

  // Unlocked state (0 active runs)
  const unlockedState = makeState([]);
  const unlocked = buildRenderers(unlockedState);
  assert.equal(unlocked.isConfigLockedByActiveRun(), false);
  assert.equal(unlocked.renderRunningLockBanner(), '');
  const unlockedBackup = unlocked.renderBackupTab();
  assert.ok(!unlockedBackup.includes('running-lock-banner'));
  assert.ok(!/id="btn-import-cfg"[^>]*disabled/u.test(unlockedBackup));
});

test('ensureActiveRunPolling polls on locked config tabs, auto-unlocks when drained, and server lock fallback syncs activeRuns', async () => {
  const app = await readUiAppSource();
  const getActiveSrc = extractFunctionSource(app, 'function getActiveRunsList(');
  const pollSrc = extractFunctionSource(app, 'function ensureActiveRunPolling(');
  const lockErrSrc = extractFunctionSource(app, 'function isConfigLockedError(');
  const syncSrc = extractFunctionSource(app, 'async function syncActiveRunsAfterLockError(');

  let intervalFn = null;
  let clearedTimer = null;
  let renders = 0;
  let pollResponse = { activeRun: { id: 'r1' }, activeRuns: [{ id: 'r1' }] };

  const uiState = {
    tab: 'routing',
    stateEpoch: 1,
    runsReqSeq: 0,
    cancellingRun: false,
    activeRunTimer: null,
    activeRunInFlight: false,
    activeRunErrors: 0,
    dragging: false,
    pendingRenderAfterDrag: false,
    pendingRenderAfterEdit: false,
    data: { activeRun: { id: 'r1' }, activeRuns: [{ id: 'r1' }], runs: [], cooldowns: {} },
  };

  const LOCKED_CONFIG_TABS = new Set(['routing', 'providers', 'keys', 'backup']);
  const harness = new Function(
    'disposed', 'uiState', 'LOCKED_CONFIG_TABS', 'document', 'setInterval', 'clearInterval',
    'callTool', 'syncHeaderHealth', 'render', 'panelRoot', 'isEditingFormInput',
    'sameActiveRunBranches', 'hasSameObjectKeys', 'formatDuration', 'tr',
    `${getActiveSrc}\n${pollSrc}\n${lockErrSrc}\n${syncSrc}
     return { ensureActiveRunPolling, isConfigLockedError, syncActiveRunsAfterLockError };`,
  )(
    false,
    uiState,
    LOCKED_CONFIG_TABS,
    { hidden: false },
    (fn) => {
      intervalFn = fn;
      return 77;
    },
    (id) => {
      clearedTimer = id;
    },
    async (tool) => {
      assert.equal(tool, 'app_get_runs');
      return pollResponse;
    },
    () => {},
    () => {
      renders += 1;
    },
    { querySelector: () => null },
    () => false,
    () => true,
    () => true,
    () => '1s',
    (k) => (k === 'errConfigLockedWhileRunning' ? 'Tasks are currently running.' : k),
  );

  // Starts polling on locked config tab ('routing')
  harness.ensureActiveRunPolling();
  assert.equal(uiState.activeRunTimer, 77);
  assert.equal(typeof intervalFn, 'function');

  // Same active count does not trigger redundant re-render on config tab
  await intervalFn();
  assert.equal(renders, 0);

  // Draining to 0 triggers preserveView re-render (auto-unlock) and stops timer
  pollResponse = { activeRun: null, activeRuns: [] };
  await intervalFn();
  assert.equal(renders, 1);
  assert.deepEqual(uiState.data.activeRuns, []);
  assert.equal(clearedTimer, 77);
  assert.equal(uiState.activeRunTimer, null);

  // While dragging, auto-unlock defers render via pendingRenderAfterDrag
  uiState.data.activeRuns = [{ id: 'r2' }];
  uiState.dragging = true;
  renders = 0;
  harness.ensureActiveRunPolling();
  await intervalFn();
  assert.equal(renders, 0);
  assert.equal(uiState.pendingRenderAfterDrag, true);
  assert.equal(uiState.activeRunTimer, null);

  // Non-locked non-runs tab stops polling
  uiState.dragging = false;
  uiState.data.activeRuns = [{ id: 'r3' }];
  uiState.tab = 'routing';
  harness.ensureActiveRunPolling();
  assert.equal(uiState.activeRunTimer, 77);
  uiState.tab = 'language';
  harness.ensureActiveRunPolling();
  assert.equal(uiState.activeRunTimer, null);

  // Server lock error detection & fallback sync
  assert.equal(harness.isConfigLockedError({ code: 'CONFIG_LOCKED_WHILE_RUNNING', message: 'other' }), true);
  assert.equal(harness.isConfigLockedError(new Error('当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务')), true);
  assert.equal(harness.isConfigLockedError(new Error('Tasks are currently running.')), true);
  assert.equal(harness.isConfigLockedError(new Error('Network error')), false);

  uiState.tab = 'keys';
  uiState.data.activeRuns = [];
  renders = 0;
  pollResponse = { activeRun: { id: 'r9' }, activeRuns: [{ id: 'r9' }] };
  await harness.syncActiveRunsAfterLockError();
  assert.deepEqual(uiState.data.activeRuns, [{ id: 'r9' }]);
  assert.equal(renders, 1);
  assert.equal(uiState.activeRunTimer, 77);
});

test('getSlotStatusBadge returns ok/err state for rank-num pills and omits inline Ready badge', async () => {
  const appSrc = await readUiAppSource();
  const cssSrc = await readUiStylesSource();
  assert.match(cssSrc, /\.rank-num\.rank-ok\s*\{/u);
  assert.match(cssSrc, /\.rank-num\.rank-err\s*\{/u);

  const isKeySrc = extractFunctionSource(appSrc, 'function isKeyUsableUi(');
  const subSrc = extractFunctionSource(appSrc, 'function resolveSubscriptionCliUi(');
  const badgeSrc = extractFunctionSource(appSrc, 'function getSlotStatusBadge(');
  const candSrc = extractFunctionSource(appSrc, 'function getPreferredCliCandidatesUi(');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tr = (k, vars = {}) => {
    const map = {
      ready: 'Ready',
      readyWithKeys: `Ready (${vars.usable}/${vars.total} Keys)`,
      disabledBadge: 'Disabled',
      missingCli: `Missing ${vars.cli}`,
      noKeyConfigured: 'No Key',
      noUsableKey: 'No usable Key',
      noModelSelected: 'No model',
      cooldownNormal: `Cooldown ${vars.sec}s`,
      cooldownQuota: `Quota ${vars.sec}s`,
      btnClearCooldown: 'Clear',
      httpPlanOnly: 'Direct API: Plan Only',
      geminiPlanOnly: 'Gemini Native: Plan Only',
    };
    return map[k] || k;
  };
  const uiState = {
    data: {
      config: {
        providers: {
          agy: { id: 'agy', kind: 'subscription', cli: 'agy', enabled: true, defaultModel: 'gemini-4-carbon' },
          openai: { id: 'openai', kind: 'payg', wireApi: 'responses', enabled: true, defaultModel: 'gpt-5.4' },
          deepseek: { id: 'deepseek', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: 'deepseek-reasoner' },
          emptyProv: { id: 'emptyProv', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: 'm1' },
        },
      },
      clis: {
        agy: { installed: true },
        codex: { installed: true },
      },
      keys: {
        openai: [{ enabled: true, status: 'ok' }, { enabled: false, status: 'ok' }],
        deepseek: [{ enabled: true, status: 'ok' }],
        emptyProv: [],
      },
      cooldowns: {},
    },
  };
  const getSlotStatusBadge = new Function(
    'uiState',
    'tr',
    'esc',
    'cliDisplayName',
    'isPackyRestrictedGroupUi',
    'getPackyRequiredCliUi',
    'isPackyProviderUi',
    'isUnifiedPackyProviderUi',
    'getPackyGroupUi',
    'isPackyGroupRestrictedUi',
    'getPackyGroupRequiredCliUi',
    'getPackyGroupRecommendedWireUi',
    `${subSrc}\n${candSrc}\n${isKeySrc}\n${badgeSrc}\nreturn getSlotStatusBadge;`,
  )(
    uiState,
    tr,
    esc,
    (id) => id,
    () => false,
    () => '',
    () => false,
    () => false,
    () => '',
    () => false,
    () => '',
    () => '',
  );

  const okSub = getSlotStatusBadge({ providerId: 'agy', model: 'gemini-4-carbon', enabled: true, runner: 'auto' }, 'plan');
  assert.deepEqual(okSub, { state: 'ok', title: 'Ready', html: '' });

  const okHttp = getSlotStatusBadge({ providerId: 'deepseek', model: 'deepseek-reasoner', enabled: true, runner: 'http' }, 'plan');
  assert.deepEqual(okHttp, { state: 'ok', title: 'Ready (1/1 Keys)', html: '' });

  const okCli = getSlotStatusBadge({ providerId: 'openai', model: 'gpt-5.4', enabled: true, runner: 'codex' }, 'implement');
  assert.deepEqual(okCli, { state: 'ok', title: 'Ready (1/2 Keys)', html: '' });

  const errNoKey = getSlotStatusBadge({ providerId: 'emptyProv', model: 'm1', enabled: true, runner: 'auto' }, 'plan');
  assert.equal(errNoKey.state, 'err');
  assert.equal(errNoKey.title, 'No Key');
  assert.ok(errNoKey.html.includes('No Key'));

  const errDisabled = getSlotStatusBadge({ providerId: 'agy', model: 'gemini-4-carbon', enabled: false, runner: 'auto' }, 'plan');
  assert.equal(errDisabled.state, 'err');
  assert.equal(errDisabled.title, 'Disabled');

  const errPlanOnly = getSlotStatusBadge({ providerId: 'deepseek', model: 'deepseek-reasoner', enabled: true, runner: 'http' }, 'implement');
  assert.equal(errPlanOnly.state, 'err');
  assert.equal(errPlanOnly.title, 'Direct API: Plan Only');

  uiState.data.cooldowns = { openai: { status: 'rate_limit', remainingSec: 42 } };
  const errCooldown = getSlotStatusBadge({ providerId: 'openai', model: 'gpt-5.4', enabled: true, runner: 'codex' }, 'plan');
  assert.equal(errCooldown.state, 'err');
  assert.ok(errCooldown.html.includes('data-clear-cooldown="openai"'));

  // Verify renderRoutingTab keeps .slot-meta concise (model ID + effort badge only; runner/quotaGroup moved to title tooltip)
  assert.match(appSrc, /const metaTitle = extraMetaParts\.length > 0 \? \[slot\.model, \.\.\.extraMetaParts\]\.filter\(Boolean\)\.join\(' · '\) : '';/u);
  assert.match(appSrc, /<div class="slot-meta"\$\{metaTitleAttr\}>\$\{slot\.model \? `<span>\$\{esc\(slot\.model\)\}<\/span>` : ''\}\$\{effortBadge\}<\/div>/u);
  assert.equal(appSrc.includes("extraMeta ? `<span>"), false, 'visible extraMeta text must not be rendered inside .slot-meta');
});

test('resolveCopyBaseUrlTarget copies custom value when filled, falls back to defaultUrl, and ignores placeholder', async () => {
  const appSrc = await readUiAppSource();
  const fnSrc = extractFunctionSource(appSrc, 'function resolveCopyBaseUrlTarget(');
  const resolveCopyBaseUrlTarget = new Function(`${fnSrc}\nreturn resolveCopyBaseUrlTarget;`)();

  assert.equal(
    resolveCopyBaseUrlTarget({
      value: '  https://custom.example.com/v1  ',
      dataset: { defaultUrl: 'https://opencode.ai/inference/go/openai/v1' },
      placeholder: 'https://opencode.ai/inference/go/openai/v1',
    }),
    'https://custom.example.com/v1',
  );
  assert.equal(
    resolveCopyBaseUrlTarget({
      value: '   ',
      dataset: { defaultUrl: 'https://opencode.ai/inference/go/openai/v1' },
      placeholder: 'https://opencode.ai/inference/go/openai/v1',
    }),
    'https://opencode.ai/inference/go/openai/v1',
  );
  assert.equal(
    resolveCopyBaseUrlTarget({
      value: '',
      dataset: { defaultUrl: '' },
      placeholder: 'https://api.example.com/v1',
    }),
    '',
  );

  // Both edit and add provider forms must expose the copy button and data-default-url attribute
  assert.match(appSrc, /data-copy-baseurl="add-prov-baseurl"/u);
  assert.match(appSrc, /(?:id="add-prov-baseurl"|idAttrs\(["']add-prov-baseurl["']\))[^>]*data-default-url="/u);
  assert.match(appSrc, /data-copy-baseurl="prov-baseurl"/u);
  assert.match(appSrc, /(?:id="prov-baseurl"|idAttrs\(["']prov-baseurl["']\))[^>]*data-default-url="/u);
});

test('openUpdaterEntry navigates to runs tab, expands updater-panel, scrolls into view, and topUpdateTo uses clear copy', async () => {
  const appSrc = await readUiAppSource();
  const fnSrc = extractFunctionSource(appSrc, 'function openUpdaterEntry(');

  const tabs = [];
  let scrolledArgs = null;
  const fakeDetails = {
    open: false,
    scrollIntoView(args) {
      scrolledArgs = args;
    },
  };
  const openUpdaterEntry = new Function('setTab', 'panelRoot', `${fnSrc}\nreturn openUpdaterEntry;`)(
    (t) => tabs.push(t),
    {
      querySelector(sel) {
        return sel === 'details[data-details-id="updater-panel"]' ? fakeDetails : null;
      },
    },
  );
  openUpdaterEntry();
  assert.deepEqual(tabs, ['runs']);
  assert.equal(fakeDetails.open, true);
  assert.deepEqual(scrolledArgs, { behavior: 'smooth', block: 'nearest' });

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = await readAgyLocaleDict(lang);
    assert.ok(typeof dict.topUpdateTo === 'string' && dict.topUpdateTo.trim().length > 0, `${lang} topUpdateTo empty`);
    assert.equal(dict.topUpdateTo.includes('{version}'), false, `${lang} topUpdateTo must not include {version}`);
    if (lang === 'zh') assert.equal(dict.topUpdateTo, '发现新版本');
  }
});

test('provider form and runner options stay strictly aligned with protocol and CLI capabilities', async () => {
  const appSrc = await readUiAppSource();
  const fns = [
    'function isPackyProviderUi(',
    'function getPackyGroupUi(',
    'function isPackyRestrictedGroupUi(',
    'function getPackyRequiredCliUi(',
    'function providerUsesClaudeFlagsUi(',
    'function providerUsesSandboxUi(',
    'function isRunnerOptionDisabledUi(',
  ].map((sig) => extractFunctionSource(appSrc, sig));
  const { providerUsesClaudeFlagsUi, providerUsesSandboxUi, isRunnerOptionDisabledUi } = new Function(
    `${fns.join('\n')}\nreturn { providerUsesClaudeFlagsUi, providerUsesSandboxUi, isRunnerOptionDisabledUi };`,
  )();

  const packyCodex = { templateId: 'packycode-codex', kind: 'payg', cli: 'auto', wireApi: 'responses', tokenGroup: 'codex', defaultBaseUrl: 'https://cf.api.fan' };
  const packyClaude = { templateId: 'packycode-claude', kind: 'payg', cli: 'auto', wireApi: 'anthropic', tokenGroup: 'cc', defaultBaseUrl: 'https://cf.api.fan' };
  const packyGemini = { templateId: 'packycode-gemini', kind: 'payg', cli: 'auto', wireApi: 'gemini', tokenGroup: 'gemini', defaultBaseUrl: 'https://cf.api.fan' };
  const packyGeneral = { templateId: 'packycode', kind: 'payg', cli: 'auto', wireApi: 'chat', tokenGroup: '', defaultBaseUrl: 'https://cf.api.fan' };
  const claude = { templateId: 'claude', kind: 'payg', cli: 'auto', wireApi: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com' };
  const deepseek = { templateId: 'deepseek', kind: 'payg', cli: 'auto', wireApi: 'chat', defaultBaseUrl: 'https://api.deepseek.com/v1' };
  const opencodeGo = { templateId: 'opencode', kind: 'subscription', cli: 'opencode', wireApi: 'chat', defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1' };
  const agy = { builtin: true, templateId: 'agy', kind: 'subscription', cli: 'agy', wireApi: 'chat' };
  const zenChat = { templateId: 'opencode-zen', kind: 'payg', cli: 'auto', wireApi: 'chat' };

  // Claude Code flags: ONLY non-builtin, non-subscription Anthropic Messages providers
  assert.equal(providerUsesClaudeFlagsUi(packyCodex), false);
  assert.equal(providerUsesClaudeFlagsUi(packyGemini), false);
  assert.equal(providerUsesClaudeFlagsUi(packyGeneral), false);
  assert.equal(providerUsesClaudeFlagsUi(packyClaude), true);
  assert.equal(providerUsesClaudeFlagsUi(claude), true);
  assert.equal(providerUsesClaudeFlagsUi(zenChat, 'anthropic'), true);
  assert.equal(providerUsesClaudeFlagsUi(zenChat, 'responses'), false);
  assert.equal(providerUsesClaudeFlagsUi(agy, 'anthropic'), false);
  assert.equal(providerUsesClaudeFlagsUi(opencodeGo, 'anthropic'), false);

  // Sandbox fields: ONLY non-builtin, non-subscription chat/responses providers (codex / dsh)
  assert.equal(providerUsesSandboxUi(packyCodex), true);
  assert.equal(providerUsesSandboxUi(packyGeneral), true);
  assert.equal(providerUsesSandboxUi(deepseek), true);
  assert.equal(providerUsesSandboxUi(packyClaude), false);
  assert.equal(providerUsesSandboxUi(claude), false);
  assert.equal(providerUsesSandboxUi(packyGemini), false);
  assert.equal(providerUsesSandboxUi(agy), false);
  assert.equal(providerUsesSandboxUi(opencodeGo), false);
  assert.equal(providerUsesSandboxUi(zenChat, 'gemini'), false);

  // Runner dropdown compatibility
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'codex'), false);
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'http'), true);
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'claude'), true);
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'dsh'), true);
  assert.equal(isRunnerOptionDisabledUi(packyCodex, 'opencode'), true);

  assert.equal(isRunnerOptionDisabledUi(packyClaude, 'claude'), false);
  assert.equal(isRunnerOptionDisabledUi(packyClaude, 'codex'), true);
  assert.equal(isRunnerOptionDisabledUi(packyClaude, 'http'), true);

  assert.equal(isRunnerOptionDisabledUi(claude, 'claude'), false);
  assert.equal(isRunnerOptionDisabledUi(claude, 'http'), false);
  assert.equal(isRunnerOptionDisabledUi(claude, 'codex'), true);
  assert.equal(isRunnerOptionDisabledUi(claude, 'dsh'), true);

  assert.equal(isRunnerOptionDisabledUi(deepseek, 'codex'), false);
  assert.equal(isRunnerOptionDisabledUi(deepseek, 'dsh'), false);
  assert.equal(isRunnerOptionDisabledUi(deepseek, 'http'), false);
  assert.equal(isRunnerOptionDisabledUi(deepseek, 'claude'), true);
  assert.equal(isRunnerOptionDisabledUi(deepseek, 'opencode'), true);

  assert.equal(isRunnerOptionDisabledUi(packyGemini, 'http'), false);
  assert.equal(isRunnerOptionDisabledUi(packyGemini, 'codex'), true);
  assert.equal(isRunnerOptionDisabledUi(packyGemini, 'claude'), true);

  assert.equal(isRunnerOptionDisabledUi(opencodeGo, 'auto'), false);
  assert.equal(isRunnerOptionDisabledUi(opencodeGo, 'opencode'), false);
  assert.equal(isRunnerOptionDisabledUi(opencodeGo, 'codex'), true);
});

test('progressive cooldown: fast card starts countdown immediately while slow card stays loading', async () => {
  const app = await readUiAppSource();
  const pqSrc = extractFunctionSource(app, 'async function fetchProviderQuotas(');
  const agySrc = extractFunctionSource(app, 'async function fetchAgyQuota(');
  const collectSrc = extractFunctionSource(app, 'function collectEligibleQuotaTasks(');

  let resolveAgy;
  const startedCooldowns = [];
  const doneEvents = [];
  const uiState = {
    stateEpoch: 1,
    providerQuotaLoading: false,
    quotaLoading: false,
    opencodeQuotaLoading: false,
    data: {
      clis: { agy: { installed: true } },
      config: { providers: { openai: { id: 'openai', kind: 'payg', enabled: true } } },
      keys: { openai: [{ id: 'k1' }] },
      providerQuotas: {},
      agyQuota: null,
    },
  };
  const { collectEligibleQuotaTasks } = new Function(
    'uiState', 'extensions', 'callTool', 'showToast', 'tr', 'render', 'patchRefreshButtons',
    'canSafeBackgroundRender', 'startRefreshCooldown', 'getRefreshCooldownMs', 'fetchOpencodeQuota',
    `${pqSrc}\n${agySrc}\n${collectSrc}\nreturn { collectEligibleQuotaTasks };`,
  )(
    uiState,
    {},
    (tool) => {
      if (tool === 'app_refresh_provider_quotas') {
        return Promise.resolve({ providerQuotas: { openai: { ok: true } } });
      }
      if (tool === 'app_refresh_agy_quota') {
        return new Promise((r) => { resolveAgy = r; });
      }
      throw new Error(`unexpected ${tool}`);
    },
    () => {},
    (k) => k,
    () => {},
    () => {},
    () => false,
    (key) => startedCooldowns.push(key),
    () => 0,
    () => Promise.resolve(false),
  );

  const { tasks } = collectEligibleQuotaTasks({
    forceRefresh: true,
    onTaskDone: (key, updated) => doneEvents.push({ key, updated }),
  });
  await new Promise((r) => setTimeout(r, 10));

  // Fast providers task already finished & started countdown; slow agy is STILL loading!
  assert.deepEqual(startedCooldowns, ['providers']);
  assert.deepEqual(doneEvents, [{ key: 'providers', updated: true }]);
  assert.equal(uiState.providerQuotaLoading, false);
  assert.equal(uiState.quotaLoading, true);

  resolveAgy({ agyQuota: { ok: true } });
  await Promise.allSettled(tasks);
  assert.deepEqual(startedCooldowns, ['providers', 'agy']);
  assert.equal(uiState.quotaLoading, false);
});

function extractEventHandlerSource(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `Could not find event binding: ${marker}`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart >= 0, `Could not find handler body for ${marker}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  assert.fail(`Unbalanced braces in handler for ${marker}`);
}

function extractObjectLiteralSource(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `Could not find object literal: ${marker}`);
  const braceStart = source.indexOf('{', start);
  assert.ok(braceStart >= 0, `Could not find opening brace for ${marker}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`Unbalanced braces in ${marker}`);
}

test('getSlotStatusBadge keeps Stage 3 Auto ready via dsh fallback and rejects PAYG opencode runner', async () => {
  const appSrc = await readUiAppSource();
  const isKeySrc = extractFunctionSource(appSrc, 'function isKeyUsableUi(');
  const subSrc = extractFunctionSource(appSrc, 'function resolveSubscriptionCliUi(');
  const badgeSrc = extractFunctionSource(appSrc, 'function getSlotStatusBadge(');
  const candSrc = extractFunctionSource(appSrc, 'function getPreferredCliCandidatesUi(');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tr = (k, vars = {}) => {
    const map = {
      ready: 'Ready',
      readyWithKeys: `Ready (${vars.usable}/${vars.total} Keys)`,
      missingCli: `Missing ${vars.cli}`,
      badgeSubCli: 'Subscription · Official CLI',
      noKeyConfigured: 'No Key',
      noUsableKey: 'No usable Key',
      noModelSelected: 'No model',
    };
    return map[k] || k;
  };
  const cliNames = { agy: 'Antigravity', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode' };
  const uiState = {
    data: {
      config: {
        providers: {
          agy: { id: 'agy', kind: 'subscription', cli: 'agy', enabled: true, defaultModel: 'gemini-4-carbon' },
          qwen: { id: 'qwen', name: 'Qwen Relay', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: '' },
          paygOc: { id: 'paygOc', name: 'Relay', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: '' },
        },
      },
      clis: {
        agy: { installed: true },
        codex: { installed: false },
        dsh: { installed: true },
        opencode: { installed: true },
      },
      keys: {
        qwen: [{ enabled: true, status: 'ok' }],
        paygOc: [{ enabled: true, status: 'ok' }],
      },
      cooldowns: {},
    },
  };
  const getSlotStatusBadge = new Function(
    'uiState',
    'tr',
    'esc',
    'cliDisplayName',
    'isPackyRestrictedGroupUi',
    'getPackyRequiredCliUi',
    'isPackyProviderUi',
    'isUnifiedPackyProviderUi',
    'getPackyGroupUi',
    'isPackyGroupRestrictedUi',
    'getPackyGroupRequiredCliUi',
    'getPackyGroupRecommendedWireUi',
    `${subSrc}\n${candSrc}\n${isKeySrc}\n${badgeSrc}\nreturn getSlotStatusBadge;`,
  )(
    uiState,
    tr,
    esc,
    (id) => cliNames[id] || id,
    () => false,
    () => '',
    () => false,
    () => false,
    () => '',
    () => false,
    () => '',
    () => '',
  );

  // Stage 3 Auto + wireApi 'chat' + non-OpenAI model + only dsh installed → Ready (mirrors router.mjs resolveRuntimeRunner)
  const okDsh = getSlotStatusBadge({ providerId: 'qwen', model: 'qwen3.8-max', enabled: true, runner: 'auto' }, 'implement');
  assert.equal(okDsh.state, 'ok', 'dsh must satisfy Stage 3 Auto for non-OpenAI chat models when Codex is missing');
  assert.equal(okDsh.title, 'Ready (1/1 Keys)');

  // Same setup without any installed CLI still reports the missing preferred CLI
  uiState.data.clis.dsh.installed = false;
  const errNoDsh = getSlotStatusBadge({ providerId: 'qwen', model: 'qwen3.8-max', enabled: true, runner: 'auto' }, 'implement');
  assert.equal(errNoDsh.state, 'err');
  assert.equal(errNoDsh.title, 'Missing Codex');

  // OpenAI Responses-compatible models must NOT take the dsh fallback path
  uiState.data.clis.dsh.installed = true;
  const errGpt = getSlotStatusBadge({ providerId: 'qwen', model: 'gpt-5.4', enabled: true, runner: 'auto' }, 'implement');
  assert.equal(errGpt.state, 'err');
  assert.equal(errGpt.title, 'Missing Codex');

  // Codex installed remains the primary Ready path
  uiState.data.clis.codex.installed = true;
  const okCodex = getSlotStatusBadge({ providerId: 'qwen', model: 'qwen3.8-max', enabled: true, runner: 'auto' }, 'implement');
  assert.equal(okCodex.state, 'ok');

  // PAYG slot pinned to the opencode runner must warn even when opencode CLI IS installed
  const errPaygOc = getSlotStatusBadge({ providerId: 'paygOc', model: 'm1', enabled: true, runner: 'opencode' }, 'plan');
  assert.equal(errPaygOc.state, 'err', 'opencode runner is subscription-only; PAYG slots must not show Ready');
  assert.ok(errPaygOc.html.includes('badge-warn'));
  assert.ok(errPaygOc.title.includes('OpenCode'));
  assert.ok(errPaygOc.title.includes('Subscription · Official CLI'));

  // Subscription opencode provider keeps its existing Ready path
  const okSub = getSlotStatusBadge({ providerId: 'agy', model: 'gemini-4-carbon', enabled: true, runner: 'auto' }, 'implement');
  assert.deepEqual(okSub, { state: 'ok', title: 'Ready', html: '' });
});

test('countEligibleStageModelsUi skips opencode runner slots on non-subscription providers', async () => {
  const app = await readUiAppSource();
  const subSrc = extractFunctionSource(app, 'function resolveSubscriptionCliUi(');
  const fnSrc = extractFunctionSource(app, 'function countEligibleStageModelsUi(');
  const uiState = {
    data: {
      config: {
        providers: {
          ocSub: { id: 'ocSub', kind: 'subscription', cli: 'opencode', enabled: true },
          paygA: { id: 'paygA', kind: 'payg', wireApi: 'chat', enabled: true },
          paygB: { id: 'paygB', kind: 'payg', wireApi: 'chat', enabled: true },
        },
        routing: {
          plan: [
            { id: 'p1', providerId: 'ocSub', runner: 'opencode', model: 'm1', enabled: true },
            { id: 'p2', providerId: 'paygA', runner: 'opencode', model: 'm2', enabled: true },
            { id: 'p3', providerId: 'paygB', runner: 'auto', model: 'm3', enabled: true },
          ],
          implement: [
            { id: 'i1', providerId: 'ocSub', runner: 'opencode', model: 'm1', enabled: true },
            { id: 'i2', providerId: 'paygA', runner: 'opencode', model: 'm2', enabled: true },
            { id: 'i3', providerId: 'paygB', runner: 'auto', model: 'm3', enabled: true },
          ],
        },
      },
    },
  };
  const countFn = new Function(
    'uiState',
    'FORBIDDEN_UI_OBJECT_KEYS',
    `${subSrc}\n${fnSrc}; return countEligibleStageModelsUi;`,
  )(uiState, new Set(['__proto__', 'constructor', 'prototype', 'toString']));

  assert.equal(countFn('plan', 'parallel'), 2, 'PAYG opencode slot is skipped; subscription opencode & auto slots count');
  assert.equal(countFn('implement', 'parallel'), 2, 'PAYG opencode slot is skipped in Stage 3 too');
});

test('renderClisTab disables install buttons and Homebrew switch while config is locked by an active run', async () => {
  const appSrc = await readUiAppSource();
  const clisTabSrc = extractFunctionSource(appSrc, 'function renderClisTab(');
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tr = (k) => k;
  const uiState = {
    lang: 'en',
    confirmUninstallCliId: null,
    data: {
      clis: {
        codex: {
          id: 'codex',
          name: 'Codex',
          installed: false,
          canAutoInstall: true,
          canAutoUninstall: false,
          homebrewAvailable: true,
          installJob: { state: 'idle', action: 'install' },
        },
      },
      config: { preferHomebrew: true },
    },
  };
  const makeRenderer = (locked) =>
    new Function(
      'uiState', 'tr', 'esc', 'isConfigLockedByActiveRun', 'renderRunningLockBanner', 'renderInfoTip', 'formatCliJobStateI18n',
      'idAttrs', 'domId', 'platformProfile', 'GRIP_ICON_SVG', 'resolveCliDisplayOrder',
      `${clisTabSrc}; return renderClisTab;`,
    )(uiState, tr, esc, () => locked, () => '', () => '', () => 'idle', (n) => `id="${n}" data-id="${n}"`, (n) => n, { id: 'agy', builtinProviderId: 'agy', cliDisplayOrder: ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh'] }, '<svg/>', resolveCliDisplayOrder);

  const lockedHtml = makeRenderer(true)();
  assert.match(lockedHtml, /data-cli-install="codex"[^>]*disabled/u, 'install button must be disabled while a run locks the config');
  assert.match(lockedHtml, /id="chk-prefer-homebrew"[^>]*disabled/u, 'Homebrew switch must be disabled while a run locks the config');

  assert.match(lockedHtml, /data-cli-hide="codex"[^>]*disabled/u, 'hide button must be disabled while a run locks the config');

  const unlockedHtml = makeRenderer(false)();
  assert.doesNotMatch(unlockedHtml, /data-cli-install="codex"[^>]*disabled/u);
  assert.doesNotMatch(unlockedHtml, /id="chk-prefer-homebrew"[^>]*disabled/u);
  assert.match(unlockedHtml, /data-cli-hide="codex"/u);
  // Single visible CLI => no drag handle, no hidden tray
  assert.doesNotMatch(unlockedHtml, /data-cli-drag-idx=/u);
  assert.doesNotMatch(unlockedHtml, /cli-hidden-tray/u);

  // Saved order + hidden list: sortable visible cards, hidden CLIs collected in the tray popover
  uiState.data.clis.agy = { id: 'agy', name: 'Antigravity CLI', installed: true, version: '1.0.0', canAutoInstall: true, installJob: { state: 'idle' } };
  uiState.data.clis.pi = { id: 'pi', name: 'Pi CLI', installed: false, canAutoInstall: true, installJob: { state: 'idle' } };
  uiState.data.config.routing = { cliOrder: ['pi', 'codex', 'agy'], hiddenClis: ['agy'] };
  const sortedHtml = makeRenderer(false)();
  const piPos = sortedHtml.indexOf('data-cli-card-id="pi"');
  const codexPos = sortedHtml.indexOf('data-cli-card-id="codex"');
  assert.ok(piPos >= 0 && codexPos > piPos, 'saved cliOrder must drive card order');
  assert.doesNotMatch(sortedHtml, /data-cli-card-id="agy"/u, 'hidden CLI must not render as a card');
  assert.match(sortedHtml, /data-cli-drag-idx="0"[^>]*data-cli-drag-id="pi"/u);
  assert.match(sortedHtml, /class="info-tip cli-hidden-tray"/u);
  assert.match(sortedHtml, /cliHiddenTrayBtn/u);
  assert.match(sortedHtml, /data-cli-unhide="agy"/u);
  uiState.data.config.routing = { hiddenClis: ['agy', 'codex', 'pi'] };
  const allHiddenHtml = makeRenderer(false)();
  assert.match(allHiddenHtml, /cliAllHiddenHint/u);
  assert.match(allHiddenHtml, /data-cli-unhide-all="1"/u);

  // Finished install logs auto-collapse after a running job settles successfully
  assert.match(clisTabSrc, /data-collapse-on-settle="1"/u);
  assert.match(appSrc, /saved\.defaultOpen === '1' && el\.dataset\.defaultOpen === '0' && el\.dataset\.collapseOnSettle === '1'/u);

  // CLI order / hidden prefs persist through the config-locked routing save path
  assert.match(appSrc, /callTool\('app_save_routing', \{ routing: routingPatch \}\)/u);
  assert.match(appSrc, /cliOrder: applyVisibleCliOrder\(readFullCliOrder\(\), nextVisibleIds\)/u);

  // Mutations stay guarded: install + Homebrew switch run through runMutation with the config-lock option
  const installHandler = extractEventHandlerSource(appSrc, "panelRoot.querySelectorAll('[data-cli-install]')");
  assert.match(installHandler, /runMutation\(/u);
  assert.match(installHandler, /configLockedAction: true/u);
  assert.match(installHandler, /epoch !== uiState\.stateEpoch/u);
  const homebrewHandler = extractEventHandlerSource(appSrc, "byId('chk-prefer-homebrew')");
  assert.match(homebrewHandler, /configLockedAction: true/u);
  assert.match(homebrewHandler, /epoch !== uiState\.stateEpoch/u);
});

test('copy buttons fall back to copyTextToClipboard and CLI/update handlers guard stale epochs', async () => {
  const appSrc = await readUiAppSource();

  // Sandboxed iframe fallback: no raw navigator.clipboard.writeText in copy handlers
  for (const btnId of ['btn-copy-export', 'btn-copy-diag']) {
    const handler = extractEventHandlerSource(appSrc, `byId('${btnId}')?.addEventListener('click'`);
    assert.match(handler, /copyTextToClipboard\(/u, `${btnId} must copy via copyTextToClipboard`);
    assert.doesNotMatch(handler, /navigator\.clipboard\.writeText/u, `${btnId} must not call raw navigator.clipboard.writeText`);
    assert.match(handler, /if \(copied\) \{/u);
    assert.match(handler, /selectCopyShortcutToast\(\)/u, `${btnId} keeps the select+shortcut fallback`);
  }

  // Stale-response guards: epoch captured before callTool, guarded state writes, safe re-enable
  const runDetectHelper = extractFunctionSource(appSrc, 'const runCliDetectAction = async (');
  assert.match(runDetectHelper, /const epoch = uiState\.stateEpoch;/u);
  assert.match(runDetectHelper, /epoch === uiState\.stateEpoch/u);
  assert.match(runDetectHelper, /reqSeq === uiState\.cliDetectReqSeq/u);
  assert.match(runDetectHelper, /if \(btn\.isConnected\) btn\.disabled = false;/u);
  for (const marker of [
    "byId('btn-detect-all-clis')",
    "byId('btn-check-latest-clis')",
  ]) {
    const handler = extractEventHandlerSource(appSrc, marker);
    assert.match(handler, /runCliDetectAction\(/u, `${marker} must delegate to runCliDetectAction`);
  }
  const updateHandler = extractEventHandlerSource(appSrc, "byId('btn-check-update')?.addEventListener('click'");
  assert.match(updateHandler, /const epoch = uiState\.stateEpoch;/u);
  assert.match(updateHandler, /epoch === uiState\.stateEpoch/u);
  assert.match(updateHandler, /if \(btn\.isConnected\) btn\.disabled =/u);

  const detectHandler = extractEventHandlerSource(appSrc, "panelRoot.querySelectorAll('[data-cli-detect]')");
  assert.match(detectHandler, /runCliDetectAction\(/u);

  const packyHandler = extractEventHandlerSource(appSrc, "byId('btn-load-packy-groups')");
  assert.match(packyHandler, /const epoch = uiState\.stateEpoch;/u);
  assert.match(packyHandler, /epoch === uiState\.stateEpoch/u);
  assert.match(packyHandler, /uiState\.packyCatalogLoading = false;/u);
});

test('REFRESH_BTN_CONFIG drops dead idleLabel/loadingLabel properties and derives labels at render time', async () => {
  const appSrc = await readUiAppSource();
  const cfgSrc = extractObjectLiteralSource(appSrc, 'const REFRESH_BTN_CONFIG = {');
  assert.doesNotMatch(cfgSrc, /idleLabel/u, 'REFRESH_BTN_CONFIG must not carry dead idleLabel properties');
  assert.doesNotMatch(cfgSrc, /loadingLabel/u, 'REFRESH_BTN_CONFIG must not carry dead loadingLabel properties');
  assert.match(cfgSrc, /key:/u);
  assert.match(cfgSrc, /idleKey:/u);
  assert.match(cfgSrc, /loadingKey:/u);

  // Labels still resolve through i18n keys at render time
  assert.match(
    appSrc,
    /const idleLabel = cfg\.idleKey \? tr\(cfg\.idleKey\) : tr\('topRefresh'\);/u,
  );
  assert.match(
    appSrc,
    /const loadingLabel = cfg\.loadingKey \? tr\(cfg\.loadingKey\) : tr\('refreshing'\);/u,
  );
});

test('locales drop raw GEMINI_API_KEY from agyAuthGeminiApiKeyBadge and align session ID copy hint', async () => {
    const expectedBadges = {
    zh: 'Gemini API Key 模式',
    en: 'Gemini API Key Mode',
    ja: 'Gemini API Key モード',
    ko: 'Gemini API Key 모드',
    ru: 'Режим Gemini API Key',
    la: 'Modus Gemini API Key',
  };
  for (const [lang, badge] of Object.entries(expectedBadges)) {
    const dict = await readAgyLocaleDict(lang);
    assert.equal(dict.agyAuthGeminiApiKeyBadge, badge, `${lang}.json agyAuthGeminiApiKeyBadge mismatch`);
    assert.ok(!/GEMINI_API_KEY/u.test(dict.agyAuthGeminiApiKeyBadge), `${lang}.json must not expose raw GEMINI_API_KEY`);
  }
  const en = await readAgyLocaleDict('en');
  assert.equal(en.runsCopyConvIdHint, 'Click to copy session ID');
  assert.equal(en.runsConvIdLabel, 'Session ID:');
});

test('getSlotStatusBadge validates explicit slot.runner for PackyCode restricted groups and Gemini Stage 2', async () => {
  const appSrc = await readUiAppSource();
  const fnStart = appSrc.indexOf('function getSlotStatusBadge(');
  const fnEnd = appSrc.indexOf('\nfunction ', fnStart + 10);
  const badgeCode = appSrc.slice(fnStart, fnEnd);
  const packyProv = { id: 'pk', templateId: 'packycode', tokenGroup: 'cc', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'anthropic', defaultModel: 'claude-opus-4-8' };
  const gemProv = { id: 'gem', templateId: 'gemini', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'gemini', defaultModel: 'gemini-2.5-pro' };
  const fn = new Function(
    'uiState',
    'resolveSlotCooldownModelKey',
    'isProviderInCooldown',
    'tr',
    'esc',
    'formatCooldownShort',
    'isKeyUsableUi',
    'isPackyRestrictedGroupUi',
    'getPackyGroupUi',
    'getPackyRequiredCliUi',
    'isPackyProviderUi',
    'isUnifiedPackyProviderUi',
    'isPackyGroupRestrictedUi',
    'getPackyGroupRequiredCliUi',
    'getPackyGroupRecommendedWireUi',
    'cliDisplayName',
    'getPreferredCliCandidatesUi',
    'isNonSubOpencodeSlotUi',
    `${badgeCode}; return getSlotStatusBadge;`,
  );
  const getBadge = fn(
    {
      data: {
        config: { providers: { pk: packyProv, gem: gemProv } },
        cooldowns: {},
        keys: { pk: [{ id: 'k1', enabled: true, status: 'healthy' }], gem: [{ id: 'k2', enabled: true, status: 'healthy' }] },
        clis: { claude: { installed: true }, codex: { installed: true } },
      },
    },
    () => '',
    () => null,
    (k) => k,
    (s) => String(s),
    () => '',
    () => true,
    (p) => p.templateId === 'packycode' && p.tokenGroup === 'cc',
    (p) => p.tokenGroup || '',
    (p) => (p.tokenGroup === 'cc' ? 'claude' : ''),
    (p) => p.templateId === 'packycode',
    () => false,
    (g) => g === 'cc',
    (g) => (g === 'cc' ? 'claude' : ''),
    () => '',
    (c) => c,
    () => ['codex'],
    () => false,
  );
  assert.equal(getBadge({ providerId: 'pk', model: 'claude-opus-4-8', enabled: true, runner: 'http' }, 'plan').state, 'err');
  assert.equal(getBadge({ providerId: 'pk', model: 'claude-opus-4-8', enabled: true, runner: 'claude' }, 'plan').state, 'ok');
  assert.equal(getBadge({ providerId: 'gem', model: 'gemini-2.5-pro', enabled: true, runner: 'codex' }, 'plan').state, 'err');
  assert.equal(getBadge({ providerId: 'gem', model: 'gemini-2.5-pro', enabled: true, runner: 'http' }, 'plan').state, 'ok');
});

test('Round 1 UI helpers: Packy hostname precedence, agy opencode disabled, formatting, CSS attr escaping, and pendingToolResult/draft guards', async () => {
  const appSrc = await readUiAppSource();
  const fns = [
    extractFunctionSource(appSrc, 'function isPackyProviderUi('),
    extractFunctionSource(appSrc, 'function getPackyGroupUi('),
    extractFunctionSource(appSrc, 'function isPackyRestrictedGroupUi('),
    extractFunctionSource(appSrc, 'function getPackyRequiredCliUi('),
    extractFunctionSource(appSrc, 'function isRunnerOptionDisabledUi('),
    extractFunctionSource(appSrc, 'function formatMoney('),
    extractFunctionSource(appSrc, 'function formatBytes('),
    extractFunctionSource(appSrc, 'function formatDuration('),
    extractFunctionSource(appSrc, 'function escapeAttrSelectorValue('),
    extractFunctionSource(appSrc, 'function resolveSubscriptionCliUi('),
    extractFunctionSource(appSrc, 'function countEligibleStageModelsUi('),
  ];
  const uiState = {
    data: {
      config: {
        providers: {
          pk: { id: 'pk', templateId: 'packycode-claude', tokenGroup: 'cc', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'gemini', defaultModel: 'claude-opus-4-8' },
          paygEmpty: { id: 'paygEmpty', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: '' },
          gem: { id: 'gem', kind: 'payg', wireApi: 'gemini', enabled: true, defaultModel: 'gemini-2.5-pro' },
          good: { id: 'good', kind: 'payg', wireApi: 'chat', enabled: true, defaultModel: 'gpt-4o' },
        },
        routing: {
          plan: [
            { id: 's1', providerId: 'pk', runner: 'http', model: 'claude-opus-4-8', enabled: true },
            { id: 's2', providerId: 'paygEmpty', runner: 'auto', model: '', enabled: true },
            { id: 's3', providerId: 'gem', runner: 'codex', model: 'gemini-2.5-pro', enabled: true },
            { id: 's4', providerId: 'good', runner: 'auto', model: 'gpt-4o', enabled: true },
          ],
          implement: [],
        },
      },
    },
  };
  const h = new Function(
    'uiState',
    'FORBIDDEN_UI_OBJECT_KEYS',
    `${fns.join('\n')}\nreturn { isPackyProviderUi, isRunnerOptionDisabledUi, formatMoney, formatBytes, formatDuration, escapeAttrSelectorValue, countEligibleStageModelsUi };`,
  )(uiState, new Set(['__proto__', 'constructor', 'prototype', 'toString']));

  assert.equal(h.isPackyProviderUi({ templateId: 'packycode-claude', baseUrl: 'https://my-relay.example.com/v1' }), false);
  assert.equal(h.isPackyProviderUi({ baseUrl: 'https://not-packyapi.ai/v1' }), false);
  assert.equal(h.isPackyProviderUi({ baseUrl: 'https://cf.api.fan/v1' }), true);
  assert.equal(h.isRunnerOptionDisabledUi({ kind: 'subscription', cli: 'agy' }, 'opencode'), true);
  assert.equal(h.isRunnerOptionDisabledUi(uiState.data.config.providers.pk, 'http'), true);
  assert.equal(h.isRunnerOptionDisabledUi(uiState.data.config.providers.pk, 'claude'), false);
  assert.equal(h.formatMoney(-5.2, 'USD'), '-$5.20');
  assert.equal(h.formatMoney(10, 'GBP'), '10.00 GBP');
  assert.equal(h.formatBytes(Infinity), '0 B');
  assert.equal(h.formatBytes(-10), '0 B');
  assert.equal(h.formatDuration(999.6), '1.0s');
  assert.equal(h.formatDuration('1500'), '1.5s');
  assert.equal(h.escapeAttrSelectorValue('a\nb\rc\fd'), 'a\\a b\\d c\\c d');
  assert.equal(h.countEligibleStageModelsUi('plan', 'parallel'), 2, 'invalid Packy restricted http & Gemini codex slots must be excluded while auto/valid PAYG slots count');

  assert.match(appSrc, /function bumpStateEpoch\(\)\s*\{[^}]*uiState\.pendingToolResult\s*=\s*null;/s);
  assert.match(appSrc, /if \(uiState\.inFlightMutations > 0 \|\| isEditingFormInput\(\)/);
  assert.match(appSrc, /uiState\.pendingRenderAfterEdit = false;\s*if \(isConfigLockedByActiveRun\(\)\)/);
  assert.match(appSrc, /if \(res\.ok && !res\.configWriteSkipped\) delete uiState\.selectedModelsDraft\[pid\];/);
  assert.match(appSrc, /role="combobox" aria-expanded="false"/);
  assert.match(appSrc, /triggerRadiogroup\?\.addEventListener\('keydown'/);
});

test('Round 2 UI guards: isEditingFormInput skips checkbox/log filters, hasCliStructureMatch checks brew/log, canSafeBackgroundRender checks inFlightMutations, and import/updater guards', async () => {
  const appSrc = await readUiAppSource();
  const editSrc = extractFunctionSource(appSrc, 'function isEditingFormInput(');
  const checkEdit = (el) =>
    new Function('document', 'panelRoot', `${editSrc}; return isEditingFormInput();`)(
      { activeElement: el },
      { contains: (n) => n === el },
    );
  assert.equal(checkEdit({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(checkEdit({ tagName: 'INPUT', type: 'radio' }), false);
  assert.equal(checkEdit({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(checkEdit({ tagName: 'SELECT', id: 'log-filter-cat' }), false);
  assert.equal(checkEdit({ tagName: 'SELECT', id: 'log-filter-level' }), false);
  assert.equal(checkEdit({ tagName: 'SELECT', id: 'prov-wire' }), true);

  const cliMatchSrc = extractFunctionSource(appSrc, 'function hasCliStructureMatch(');
  const hasCliMatch = new Function('hasSameObjectKeys', `${cliMatchSrc}; return hasCliStructureMatch;`)(
    (a, b) => Object.keys(a || {}).join(',') === Object.keys(b || {}).join(','),
  );
  const prevC = { agy: { installed: true, version: '1', latestVersion: null, updateAvailable: false, displayPath: '/a', detectError: null, canAutoInstall: true, canAutoUninstall: true, homebrewAvailable: false, installJob: { state: 'running', action: 'install', errorCode: null, log: 'abc' } } };
  assert.equal(hasCliMatch(prevC, { agy: { ...prevC.agy, homebrewAvailable: true } }), false);
  assert.equal(hasCliMatch(prevC, { agy: { ...prevC.agy, installJob: { ...prevC.agy.installJob, log: '' } } }), false);

  assert.match(appSrc, /function canSafeBackgroundRender\(relevantTabs\)\s*\{\s*if \(uiState\.dragging \|\| uiState\.editingSlot \|\| uiState\.inFlightMutations > 0 \|\| isEditingFormInput\(\)\) return false;/);
  assert.match(appSrc, /uiState\.exportText = '';\s*uiState\.diagnosticsText = '';\s*uiState\.logEntries = \[\];/);
  assert.match(appSrc, /void triggerBackgroundQuotaSync\(\);/);
  assert.match(appSrc, /if \(uiState\.dragging\) uiState\.pendingRenderAfterDrag = true;\s*else uiState\.pendingRenderAfterEdit = true;\s*syncHeaderHealth\(\);/);
});

test('Model list grid redesign: responsive 3/2/1 columns, equal row height, single-line ellipsis with tooltip, and isolated standalone checkboxes', async () => {
  const appSrc = await readUiAppSource();
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');
  const modelChecksSrc = extractFunctionSource(appSrc, 'function renderModelCheckboxesHtml(');
  const esc = (v) => String(v ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');
  const tr = (k, vars) => `${k}:${vars?.shown}/${vars?.total}`;
  const renderModelCheckboxesHtml = new Function('esc', 'tr', `${modelChecksSrc}; return renderModelCheckboxesHtml;`)(esc, tr);

  const html = renderModelCheckboxesHtml(
    ['gemini-4-neon-high', 'very-long-model-id-"quoted"-for-tooltip'],
    new Set(['gemini-4-neon-high']),
    { disabled: true },
  );
  assert.match(html, /class="model-check is-selected" title="gemini-4-neon-high"/u);
  assert.match(html, /class="model-check" title="very-long-model-id-&quot;quoted&quot;-for-tooltip"/u);
  assert.match(html, /class="chk-model" value="gemini-4-neon-high" checked disabled/u);
  assert.match(html, /<span>very-long-model-id-&quot;quoted&quot;-for-tooltip<\/span>/u);

  assert.match(appSrc, /ev\.target\.closest\('\.model-check'\)\?\.classList\.toggle\('is-selected',\s*Boolean\(ev\.target\.checked\)\);/u);

  assert.match(baseCss, /\[data-id="model-picker-container"\]\s*\{[^}]*container:\s*model-picker\s*\/\s*inline-size/su);
  assert.match(baseCss, /\.ms-root \.model-picker-list\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)[^}]*grid-auto-rows:\s*38px/su);
  assert.match(baseCss, /@container model-picker \(inline-size < 820px\)\s*\{\s*\.ms-root \.model-picker-list\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/su);
  assert.match(baseCss, /@container model-picker \(inline-size < 520px\)\s*\{\s*\.ms-root \.model-picker-list\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/su);
  assert.match(baseCss, /\.ms-root \.model-picker-list \.model-check > span\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/su);
  assert.match(baseCss, /\.ms-root \.model-check > span\s*\{[^}]*overflow-wrap:\s*anywhere;/su);
});

test('gotoKeys shortcuts pass data-goto-key-pool and switch selectedKeyPool to the target provider', async () => {
  const providersSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'providers.js'), 'utf8');
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');

  // Providers tab emits current.id for payg/opencode and __subscriptions__ for other subscriptions
  const provExprMatch = providersSrc.match(
    /<button type="button" class="btn btn-ghost" data-goto-tab="keys" data-goto-key-pool="\$\{esc\(([^)]+)\)\}">/u,
  );
  assert.ok(provExprMatch, 'providers.js gotoKeys button must carry data-goto-key-pool');
  const evalProvTarget = new Function('current', `return (${provExprMatch[1]});`);
  assert.equal(evalProvTarget({ id: 'packycode', kind: 'payg', cli: 'auto' }), 'packycode');
  assert.equal(evalProvTarget({ id: 'opencode-go', kind: 'subscription', cli: 'opencode' }), 'opencode-go');
  assert.equal(evalProvTarget({ id: 'agy', kind: 'subscription', cli: 'agy' }), '__subscriptions__');

  // Routing tab emits p.id for PAYG empty-key card and hides OpenCode Go quota card when no key is configured
  assert.match(
    routingSrc,
    /data-goto-tab="keys" data-goto-key-pool="\$\{esc\(p\.id\)\}"/u,
  );
  assert.match(
    routingSrc,
    /if \(opencodeProviders\.length > 0 && ocKeys\.length > 0\)/u,
  );
  assert.doesNotMatch(
    routingSrc,
    /opencodeQuotaNeedKey/u,
  );

  // controller.js handler updates uiState.selectedKeyPool before calling setTab('keys')
  const handlerMatch = controllerSrc.match(
    /panelRoot\.querySelectorAll\('\[data-goto-tab\]'\)\.forEach\(\(el\) => \{[\s\S]*?\n  \}\);/u,
  );
  assert.ok(handlerMatch, 'controller.js must bind [data-goto-tab] click handler');
  const simulateClick = (initialPool, dataset) => {
    let clickFn = null;
    const el = {
      dataset,
      addEventListener(type, fn) {
        if (type === 'click') clickFn = fn;
      },
    };
    const calls = [];
    const uiState = { selectedKeyPool: initialPool };
    const panelRoot = {
      querySelectorAll(sel) {
        return sel === '[data-goto-tab]' ? [el] : [];
      },
    };
    const setTab = (tab) => {
      calls.push({ tab, poolAtSetTab: uiState.selectedKeyPool });
    };
    new Function('panelRoot', 'uiState', 'setTab', handlerMatch[0])(panelRoot, uiState, setTab);
    assert.ok(clickFn, 'click listener must be registered');
    clickFn();
    return { uiState, calls };
  };

  for (const prevPool of [null, 'deepseek']) {
    const res = simulateClick(prevPool, { gotoTab: 'keys', gotoKeyPool: 'packycode' });
    assert.equal(res.uiState.selectedKeyPool, 'packycode');
    assert.deepEqual(res.calls, [{ tab: 'keys', poolAtSetTab: 'packycode' }]);
  }

  // Navigating to Keys without data-goto-key-pool preserves existing selectedKeyPool
  const keepRes = simulateClick('deepseek', { gotoTab: 'keys' });
  assert.equal(keepRes.uiState.selectedKeyPool, 'deepseek');
  assert.deepEqual(keepRes.calls, [{ tab: 'keys', poolAtSetTab: 'deepseek' }]);
});

test('model picker renders Scheme A1 footer with select-all and clear-selected buttons across full and filtered scopes', async () => {
  const providersSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'providers.js'), 'utf8');
  const cssSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');

  // CSS layout & hover rule checks (Scheme A1 split footer, zero color literals)
  assert.match(cssSrc, /\.ms-root \.model-picker-footer\s*\{[^}]*justify-content:\s*space-between;/su);
  assert.match(cssSrc, /\.ms-root \.model-picker-bulk-actions\s*\{/u);
  assert.match(cssSrc, /\.ms-root \.model-picker-bulk-actions \.btn:hover:not\(:disabled\)\s*\{/u);

  // Extract and run renderModelPickerFooterHtml directly
  const fnStart = providersSrc.indexOf('function renderModelPickerFooterHtml(');
  assert.ok(fnStart >= 0, 'renderModelPickerFooterHtml must exist in providers.js');
  const fnSrc = extractFunctionSource(providersSrc, 'function renderModelPickerFooterHtml(');
  const renderFooter = new Function(
    'idAttrs',
    'esc',
    'tr',
    `${fnSrc}\nreturn renderModelPickerFooterHtml;`,
  )(
    (id) => `data-id="${id}"`,
    (s) => String(s ?? ''),
    (k) => k,
  );

  // Full list with 150 models (>120 DOM cap), 150 selected -> selectAll disabled, clear enabled
  const many = Array.from({ length: 150 }, (_, idx) => `m-${idx}`);
  const htmlAllSel = renderFooter({ allModels: many, filteredModels: many, selectedSet: new Set(many), hasFilter: false, disabled: false });
  assert.match(htmlAllSel, /class="model-picker-footer"/u);
  assert.match(htmlAllSel, /data-id="btn-save-selected-models"/u);
  assert.match(htmlAllSel, /class="model-picker-bulk-actions"/u);
  assert.match(htmlAllSel, /data-id="btn-select-all-models" disabled/u);
  assert.match(htmlAllSel, /data-id="btn-clear-selected-models">clearSelectedModels</u);

  // Empty selection -> selectAll enabled, clear disabled
  const htmlNoneSel = renderFooter({ allModels: many, filteredModels: many, selectedSet: new Set(), hasFilter: false, disabled: false });
  assert.match(htmlNoneSel, /data-id="btn-select-all-models">selectAllModels</u);
  assert.match(htmlNoneSel, /data-id="btn-clear-selected-models" disabled/u);

  // Filtered scope -> switches to filtered labels and evaluates only filtered subset
  const htmlFiltered = renderFooter({
    allModels: ['a', 'b', 'glm-5'],
    filteredModels: ['glm-5'],
    selectedSet: new Set(['a']),
    hasFilter: true,
    disabled: false,
  });
  assert.match(htmlFiltered, /data-id="btn-select-all-models">selectFilteredModels</u);
  assert.match(htmlFiltered, /data-id="btn-clear-selected-models" disabled>clearFilteredModels</u);

  // Both renderProvidersTab and patchModelCatalogInPlace reuse renderModelPickerFooterHtml
  const footerCallCount = (providersSrc.match(/renderModelPickerFooterHtml\(/gu) || []).length;
  assert.equal(footerCallCount, 3, 'Expected 1 definition + 2 call sites of renderModelPickerFooterHtml');
  assert.match(providersSrc, /byId\('btn-select-all-models'\)\?\.addEventListener\('click'/u);
  assert.match(providersSrc, /byId\('btn-clear-selected-models'\)\?\.addEventListener\('click'/u);
  assert.match(providersSrc, /selectedSet\.clear\(\)/u);
});

test('terminal command blocks (.cmd-code) support click and keyboard auto-copy across all 6 locales', async () => {
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const cssSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');

  assert.match(controllerSrc, /panelRoot\.querySelectorAll\('\.cmd-code'\)\.forEach/u);
  assert.match(controllerSrc, /tr\('clickToCopyCommand'\)/u);
  assert.match(controllerSrc, /codeEl\.setAttribute\('role',\s*'button'\)/u);
  assert.match(controllerSrc, /codeEl\.classList\.add\('is-copied'\)/u);
  assert.match(controllerSrc, /codeEl\.addEventListener\('keydown'/u);
  assert.match(cssSrc, /\.ms-root\s+\.cmd-code\s*\{[\s\S]*?cursor:\s*pointer;/u);
  assert.match(cssSrc, /\.ms-root\s+\.cmd-code\.is-copied\s*\{/u);
  assert.match(cssSrc, /\.ms-root\s+\.cmd-code:hover\s*\{/u);

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = await readAgyLocaleDict(lang);
    assert.ok(
      typeof dict.clickToCopyCommand === 'string' && dict.clickToCopyCommand.trim().length > 0,
      `${lang}.json missing non-empty clickToCopyCommand`,
    );
  }
});

test('scenario presets toolbar exposes Calibrate All, remembers drawer open state, and keeps drawer expanded after save', async () => {
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');

  assert.match(controllerSrc, /model_scheduler_details_open_v1/u);
  assert.match(controllerSrc, /details\[data-remember-open="1"\]\[data-details-id\]/u);
  assert.match(routingSrc, /btn-scenario-calibrate-all/u);
  assert.match(routingSrc, /data-details-id="stage-prompts" data-remember-open="1"/u);
  assert.match(routingSrc, /toastScenarioCalibrated[\s\S]{0,80}preserveView:\s*true/u);
  assert.match(routingSrc, /toastScenarioCalibratedAll[\s\S]{0,80}preserveView:\s*true/u);
});
