import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { verifyStyleRules } from '#compliance/verify-style-rules.mjs';
import { readUiAppSource, readUiStylesSource } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('shared info-tip popover uses native Popover API, multi-instance scoping, and safe fallback', async () => {
  const appSource = await readUiAppSource();

  assert.match(appSource, /function renderInfoTip\(/u);
  assert.match(appSource, /function bindInfoTips\(/u);
  assert.match(appSource, /popover="auto"/u);
  assert.match(appSource, /popovertarget="\$\{esc\(popId\)\}"/u);
  assert.match(appSource, /popovertargetaction="hide"/u);
  assert.match(appSource, /domId\(`tip-\$\{safeId\}`\)/u);
  assert.match(appSource, /trigger(?:\?)?\.focus(?:\?)?\(\{\s*preventScroll:\s*true\s*\}\)/u);
  assert.match(appSource, /Object\.hasOwn\(HTMLElement\.prototype,\s*'popover'\)/u);
  assert.match(appSource, /CSS\.supports\('position-area',\s*'block-end'\)/u);

  // Never combine commandfor and popovertarget on the same popover button
  assert.doesNotMatch(appSource, /commandfor=/u);
  // Keep global-mode inactive notice inline on Triggers tab
  assert.match(appSource, /<div class="notice trigger-mode-keywords-notice">\$\{esc\(tr\('triggerModeKeywordsInactive'\)\)\}<\/div>/u);
});

test('info-tip CSS obeys style compliance rules and gates anchor positioning cleanly', async () => {
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');
  const stylesSource = await readUiStylesSource();

  assert.match(baseCss, /\.ms-root \.info-tip-btn\s*\{[^}]*border-radius:\s*50%;[^}]*corner-shape:\s*round;/su);
  assert.match(baseCss, /\.ms-root \.info-tip-close\s*\{[^}]*border-radius:\s*50%;[^}]*corner-shape:\s*round;/su);
  assert.match(baseCss, /@supports \(position-area: block-end\) and \(position-try-fallbacks: flip-block\)/u);
  assert.match(baseCss, /@supports not selector\(:popover-open\)/u);
  assert.match(stylesSource, /@media \(hover: hover\)[\s\S]*?\.ms-root \.info-tip-btn:hover/u);

  const res = await verifyStyleRules({
    cssPaths: [join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css')],
    clientDirs: [join(rootDir, 'packages', 'ui', 'src')],
  });
  assert.equal(res.ok, true);
});

test('no tab or extension nests renderInfoTip inside <label>, <summary>, or <button>', async () => {
  const tabsDir = join(rootDir, 'packages', 'ui', 'src', 'tabs');
  const tabFiles = (await readdir(tabsDir)).filter((f) => f.endsWith('.js')).map((f) => join(tabsDir, f));
  const extFiles = [
    join(rootDir, 'packages', 'direct-gateway', 'src', 'ui-direct-routing.js'),
    join(rootDir, 'adapters', 'agy', 'src', 'ui', 'agy-extensions.js'),
    join(rootDir, 'adapters', 'dsh', 'src', 'client', 'dsh-extensions.js'),
    join(rootDir, 'adapters', 'opencode', 'src', 'ui', 'opencode-extensions.js'),
    join(rootDir, 'adapters', 'codex', 'src', 'ui', 'codex-extensions.js'),
    join(rootDir, 'adapters', 'pi', 'src', 'ui', 'pi-extensions.js'),
    join(rootDir, 'adapters', 'hermes', 'src', 'ui', 'hermes-extensions.js'),
  ];

  for (const filePath of [...tabFiles, ...extFiles]) {
    const src = await readFile(filePath, 'utf8');
    for (const tag of ['label', 'summary', 'button']) {
      const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gu');
      for (const m of src.matchAll(re)) {
        assert.equal(
          m[0].includes('renderInfoTip('),
          false,
          `${filePath} must not nest renderInfoTip() inside <${tag}>`,
        );
      }
    }
  }
});

test('providers tab shows quotaGroupOverride gray ! tip strictly inside current.cli === agy branch', async () => {
  const src = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'providers.js'), 'utf8');
  assert.match(
    src,
    /current\.cli === 'agy'\s*\?\s*`<div class="field">[\s\S]*?<label for="\$\{domId\("prov-quota-group"\)\}">\$\{esc\(tr\('quotaGroupOverride'\)\)\}<\/label>[\s\S]*?renderInfoTip\(\{\s*id:\s*'prov-quota-group',\s*title:\s*tr\('quotaGroupOverride'\),\s*text:\s*tr\('quotaGroupHint'\)\s*\}\)/u,
  );
});

test('Antigravity channel surfaces render gray ! info-tip and non-AGY hosts place AGY quota card above Colab', async () => {
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');
  assert.match(routingSrc, /const isAgyHost = \(platformProfile\?\.builtinProviderId \?\? 'agy'\) === 'agy';/u);
  assert.match(
    routingSrc,
    /renderInfoTip\(\{\s*id:\s*'agy-quota',\s*title:\s*tr\('agyQuotaTitle'\),\s*text:\s*tr\('agyChannelInfoHint'\)\s*\}\)/u,
  );
  assert.match(routingSrc, /resolveQuotaCardOrder\(config\.routing\?\.quotaCardOrder, isAgyHost\)/u);
  assert.match(routingSrc, /applyVisibleQuotaCardOrder\(/u);
  assert.match(routingSrc, /data-quota-card-drag-idx=/u);

  const providersSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'providers.js'), 'utf8');
  assert.match(
    providersSrc,
    /current\.cli === 'agy'\s*\?\s*renderInfoTip\(\{\s*id:\s*`prov-agy-info-\$\{current\.id\}`,\s*title:\s*current\.name,\s*text:\s*tr\('agyChannelInfoHint'\)\s*\}\)\s*:\s*''/u,
  );

  const keysSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'keys.js'), 'utf8');
  assert.match(
    keysSrc,
    /p\.cli === 'agy'\s*\?\s*renderInfoTip\(\{\s*id:\s*`keys-agy-info-\$\{p\.id\}`,\s*title:\s*p\.name,\s*text:\s*tr\('agyChannelInfoHint'\)\s*\}\)\s*:\s*''/u,
  );

  const agyExtSrc = await readFile(join(rootDir, 'adapters', 'agy', 'src', 'ui', 'agy-extensions.js'), 'utf8');
  assert.match(
    agyExtSrc,
    /renderComplianceNotice\(\)\s*\{\s*return renderInfoTip\(\{\s*id:\s*'stats-agy-compliance',\s*title:\s*tr\('tabStats'\),\s*text:\s*tr\('statsAgyComplianceTip'\),?\s*\}\);/u,
  );
  assert.doesNotMatch(agyExtSrc, /class="notice stats-compliance-tip"/u);
});

test('info-tip popover renders bulleted lists with bold lead-ins and keeps Chinese hints concise', async () => {
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const baseCss = await readFile(join(rootDir, 'packages', 'ui', 'src', 'styles', 'base.css'), 'utf8');

  assert.match(controllerSrc, /function formatInfoTipBodyHtml\(/u);
  assert.match(controllerSrc, /<ul class="info-tip-list">/u);
  assert.match(controllerSrc, /<strong class="info-tip-lead">/u);
  assert.match(baseCss, /\.ms-root \.info-tip-list\s*\{/u);
  assert.match(baseCss, /\.ms-root \.info-tip-lead\s*\{/u);

  const coreZh = JSON.parse(await readFile(join(rootDir, 'packages', 'ui', 'src', 'locales-core', 'zh.json'), 'utf8'));
  const dshZh = JSON.parse(await readFile(join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay', 'zh.json'), 'utf8'));
  const overlayTimeoutPaths = [
    join(rootDir, 'adapters', 'agy', 'src', 'ui', 'locales-overlay', 'zh.json'),
    join(rootDir, 'adapters', 'dsh', 'src', 'client', 'locales-overlay', 'zh.json'),
    join(rootDir, 'adapters', 'opencode', 'src', 'ui', 'locales-overlay', 'zh.json'),
    join(rootDir, 'adapters', 'codex', 'src', 'ui', 'locales-overlay', 'zh.json'),
    join(rootDir, 'adapters', 'pi', 'src', 'ui', 'locales-overlay', 'zh.json'),
  ];

  const coreBulleted = [
    'agyChannelInfoHint',
    'quotaGroupHint',
    'packyMultiGroupSectionHint',
    'packyRestrictedKeyNote',
    'stagePromptsGlobalHint',
    'foReserveHint',
    'scenarioPresetsGlobalHint',
    'fo429Hint',
    'packyBalanceAuthHint',
    'packyStrictCliNotice',
    'fo5xxHint',
    'colabFallbackComplianceNotice',
    'providerQuotasLayoutHint',
  ];
  for (const key of coreBulleted) {
    assert.ok(coreZh[key]?.startsWith('• '), `core zh.${key} should start with bullet "• "`);
    assert.ok(coreZh[key].includes('\n• '), `core zh.${key} should contain multiple bullets`);
  }
  assert.ok(coreZh.agyChannelInfoHint.length <= 125, `core zh.agyChannelInfoHint too long: ${coreZh.agyChannelInfoHint.length}`);
  assert.ok(dshZh.agyChannelInfoHint.startsWith('• ') && dshZh.agyChannelInfoHint.length <= 165, `dsh zh.agyChannelInfoHint too long: ${dshZh.agyChannelInfoHint.length}`);
  assert.ok(dshZh.directQueueHint.startsWith('• ') && dshZh.directQueueHint.length <= 155, `dsh zh.directQueueHint too long: ${dshZh.directQueueHint.length}`);

  for (const p of overlayTimeoutPaths) {
    const obj = JSON.parse(await readFile(p, 'utf8'));
    assert.ok(obj.timeoutHint.startsWith('• ') && obj.timeoutHint.length <= 70, `${p} timeoutHint too long: ${obj.timeoutHint.length}`);
  }
});

test('API provider balances card renders question-mark layout rules tip', async () => {
  const controllerSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'controller.js'), 'utf8');
  const routingSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'routing.js'), 'utf8');

  assert.match(controllerSrc, /const INFO_TIP_QUESTION_ICON_SVG =/u);
  assert.match(controllerSrc, /icon === 'question' \? INFO_TIP_QUESTION_ICON_SVG : INFO_TIP_ICON_SVG/u);
  assert.match(
    routingSrc,
    /renderInfoTip\(\{\s*id:\s*'provider-quotas-layout',\s*title:\s*tr\('providerQuotasTitle'\),\s*text:\s*tr\('providerQuotasLayoutHint'\),\s*icon:\s*'question'\s*\}\)/u,
  );
  // Balance-only tiles: PackyCode group chips and their +N popover are gone
  assert.doesNotMatch(routingSrc, /packy-groups-popover/u);

  // CLI tab hidden tray reuses the shared popover wiring (outside-click + positioning)
  const clisSrc = await readFile(join(rootDir, 'packages', 'ui', 'src', 'tabs', 'clis.js'), 'utf8');
  assert.match(clisSrc, /class="info-tip cli-hidden-tray"/u);
  assert.match(clisSrc, /class="info-tip-popover cli-hidden-popover" popover="auto"/u);
  assert.match(clisSrc, /data-info-tip-trigger="\$\{esc\(trayPopId\)\}"/u);
  assert.match(clisSrc, /data-info-tip-popover="\$\{esc\(trayPopId\)\}"/u);
});

test('R1-P1-13: verifyStyleRules catches color literals and circular radius before and after nested CSS rules', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'ms-css-nest-r1-'));
  try {
    const preCss = join(dir, 'pre.css');
    await writeFile(
      preCss,
      '.card {\n  color: #ff0000;\n  border-radius: 50%;\n  & .inner { opacity: 1; }\n}\n',
      'utf8',
    );
    await assert.rejects(
      () => verifyStyleRules({ cssPaths: [preCss], clientDirs: [dir] }),
      (err) =>
        /hex color literal/u.test(err.message) &&
        /corner-shape: round/u.test(err.message),
    );

    const postCss = join(dir, 'post.css');
    await writeFile(
      postCss,
      '.card {\n  & .inner { opacity: 1; }\n  background: rgba(255, 0, 0, 0.5);\n  border-radius: 999px;\n}\n',
      'utf8',
    );
    await assert.rejects(
      () => verifyStyleRules({ cssPaths: [postCss], clientDirs: [dir] }),
      (err) =>
        /rgb\(\)\/hsl\(\) color function literal/u.test(err.message) &&
        /corner-shape: round/u.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
