import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FALLBACK_LANGUAGE,
  SUPPORTED_LANGUAGES as SERVER_LANGUAGES,
  computeClientLocaleTransition,
  detectServerInitialLanguage,
  parseLocaleTag,
  resolveUiLanguageFromLocale,
} from '../src/server/store.mjs';
import {
  getHtmlLang,
  getLocalizedLanguageName,
  pickFirstValidLocale,
  t,
  translateServerMessage,
} from '../src/ui/i18n.js';
import { readUiAppSource } from './helpers/ui-source.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localesDir = join(rootDir, 'src', 'ui', 'locales');

function extractPlaceholders(str) {
  return [...new Set((String(str).match(/\{[A-Za-z0-9_]+\}/gu) || []))].sort();
}

test('all JSON locale files have 100% key parity, placeholder parity, and match backend language registry', async () => {
  const index = JSON.parse(await readFile(join(localesDir, 'index.json'), 'utf8'));
  const langIds = index.languages.map((l) => l.id);

  // Backend & frontend language list must stay in sync
  assert.deepEqual(langIds, [...SERVER_LANGUAGES]);

  // Every language must define localized display names for all languages
  for (const cur of langIds) {
    assert.ok(index.localizedNames[cur], `Missing localizedNames table for "${cur}"`);
    for (const target of langIds) {
      assert.ok(
        typeof index.localizedNames[cur][target] === 'string' && index.localizedNames[cur][target].trim(),
        `Missing localizedNames["${cur}"]["${target}"]`,
      );
    }
  }

  // Canonical baseline: zh.json
  const baseDict = JSON.parse(await readFile(join(localesDir, 'zh.json'), 'utf8'));
  const baseKeys = Object.keys(baseDict).sort();
  assert.ok(baseKeys.length > 100);

  for (const lang of langIds) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    const keys = Object.keys(dict).sort();

    const missing = baseKeys.filter((k) => !(k in dict));
    const extra = keys.filter((k) => !(k in baseDict));
    assert.deepEqual(missing, [], `Locale "${lang}.json" is missing keys: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `Locale "${lang}.json" has unexpected extra keys: ${extra.join(', ')}`);

    for (const key of baseKeys) {
      assert.equal(typeof dict[key], 'string', `${lang}.json["${key}"] must be a string`);
      assert.ok(dict[key].trim().length > 0, `${lang}.json["${key}"] must not be empty`);

      const expectedVars = extractPlaceholders(baseDict[key]);
      const actualVars = extractPlaceholders(dict[key]);
      assert.deepEqual(
        actualVars,
        expectedVars,
        `Placeholder mismatch in ${lang}.json["${key}"]: expected ${JSON.stringify(expectedVars)}, got ${JSON.stringify(actualVars)}`,
      );
    }
  }

  // Reverse check: every tr('...') key referenced in src/ui/app.js must exist in zh.json
  const appSource = await readUiAppSource();
  const i18nSource = await readFile(join(rootDir, 'src', 'ui', 'i18n.js'), 'utf8');
  const combinedUiSrc = `${appSource}\n${i18nSource}`;
  const referencedKeys = [...new Set([...appSource.matchAll(/\btr\(\s*['"]([A-Za-z0-9_]+)['"]/gu)].map((m) => m[1]))];
  assert.ok(referencedKeys.length > 50);
  const missingInBase = referencedKeys.filter((k) => !(k in baseDict));
  assert.deepEqual(missingInBase, [], `src/ui/app.js references undefined i18n keys: ${missingInBase.join(', ')}`);

  // Unused-key check: every key in zh.json must appear as a quoted literal in app.js or i18n.js
  const unusedKeys = baseKeys.filter(
    (k) => !combinedUiSrc.includes(`'${k}'`) && !combinedUiSrc.includes(`"${k}"`),
  );
  assert.deepEqual(unusedKeys, [], `Unused dead i18n keys in locales: ${unusedKeys.join(', ')}`);
});

test('Triggers tab wires native Orchestrator auto-yield switch and styles', async () => {
  const appSource = await readUiAppSource();
  const stylesSource = await readFile(join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');

  assert.match(appSource, /id="toggle-yield-orchestrator"/);
  assert.match(appSource, /role="switch"/);
  assert.match(appSource, /aria-describedby="hint-yield-orchestrator"/);
  assert.match(appSource, /data-orchestrator-mode=/);
  assert.match(appSource, /orchestratorYield/);
  assert.match(
    appSource,
    /action:\s*'set_orchestrator_yield',\s*mode,\s*yieldToOrchestrator:\s*nextVal/u,
    'set_orchestrator_yield call must pass mode and yieldToOrchestrator',
  );
  assert.match(appSource, /chk\.checked = !nextVal/);
  assert.match(stylesSource, /\.trigger-orchestrator-row\s*\{/);

  const yieldLocaleKeys = [
    'triggerYieldOrchestratorKeywordsLabel',
    'triggerYieldOrchestratorGlobalLabel',
    'triggerYieldOrchKeywordsOn',
    'triggerYieldOrchKeywordsOff',
    'triggerYieldOrchGlobalOn',
    'triggerYieldOrchGlobalOff',
  ];
  for (const key of yieldLocaleKeys) {
    assert.ok(appSource.includes(`'${key}'`), `src/ui/app.js must reference i18n key "${key}"`);
  }

  // Extract renderTriggersTab() and verify the Orchestrator row renders in both modes.
  const fnStart = appSource.indexOf('function renderTriggersTab()');
  assert.notEqual(fnStart, -1, 'Expected renderTriggersTab() in UI sources');
  const fnEndMatch = /\n  \}\r?\n/u.exec(appSource.slice(fnStart));
  assert.ok(fnEndMatch, 'Could not locate end of renderTriggersTab()');
  const renderTriggersTabSource = appSource.slice(fnStart, fnStart + fnEndMatch.index + fnEndMatch[0].length);

  assert.match(renderTriggersTabSource, /data-orchestrator-mode="\$\{esc\(triggerMode\)\}"/u);
  assert.match(renderTriggersTabSource, /orchestratorYield/u);

  const triggerModeCardMatch = /<section class="card">[\s\S]*?<\/section>/u.exec(renderTriggersTabSource);
  assert.ok(triggerModeCardMatch, 'Expected Trigger Mode card section in renderTriggersTab()');
  const triggerModeCard = triggerModeCardMatch[0];

  assert.match(
    triggerModeCard,
    /<p class="trigger-mode-hint">[\s\S]*?<\/p>\s*<div class="trigger-orchestrator-row">/u,
    'Orchestrator yield row must render unconditionally inside the Trigger Mode card',
  );
  assert.match(
    triggerModeCard,
    /<div class="trigger-orchestrator-row">[\s\S]*?<\/div>\s*<\/section>$/u,
    'Orchestrator yield row must be the last direct child of the Trigger Mode card',
  );
  assert.doesNotMatch(
    triggerModeCard,
    /triggerMode\s*===\s*['"]global['"]\s*\?\s*`[\s\S]*?trigger-orchestrator-row/u,
    "Orchestrator yield row must not be gated by triggerMode === 'global'",
  );
});

test('t() does not expand replacement patterns like $& or $$ in interpolated values', () => {
  assert.equal(t('en', 'toastProviderAdded', { name: 'Foo $& Bar' }), 'Provider added: Foo $& Bar');
  assert.equal(t('en', 'toastProviderAdded', { name: 'Price $$100' }), 'Provider added: Price $$100');
  assert.equal(t('zh', 'toastProviderAdded', { name: 'A$`B$\'C$&D' }), '已添加渠道：A$`B$\'C$&D');
});

test('routingConcurrencySelectLabel exists with exact values across all 6 locales', async () => {
  const expected = {
    zh: '并发数量',
    en: 'Concurrency',
    ja: '並列数',
    ko: '병렬 수',
    ru: 'Параллельность',
    la: 'Numerus parallelus',
  };
  for (const [lang, value] of Object.entries(expected)) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    assert.equal(dict.routingConcurrencySelectLabel, value, `${lang}.json routingConcurrencySelectLabel mismatch`);
  }
});

test('updaterLogRollbackFailed preserves backup dir, update error, and rollback error across all locales', async () => {
  const backupDir = '/tmp/ms-backup-2026';
  const copyErr = 'EACCES: copy failed';
  const rollbackErr = 'EROFS: restore failed';
  const raw = `更新失败且回滚失败（已保留备份目录：${backupDir}）：${copyErr} | 回滚错误：${rollbackErr}`;

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    assert.deepEqual(
      extractPlaceholders(dict.updaterLogRollbackFailed),
      ['{backupDir}', '{err}', '{rollbackErr}'],
      `${lang}.json updaterLogRollbackFailed must declare all 3 recovery placeholders`,
    );
    const out = translateServerMessage(lang, raw);
    assert.ok(out.includes(backupDir), `${lang}: missing backupDir in "${out}"`);
    assert.ok(out.includes(copyErr), `${lang}: missing update error in "${out}"`);
    assert.ok(out.includes(rollbackErr), `${lang}: missing rollback error in "${out}"`);
    assert.ok(!/\{(?:backupDir|err|rollbackErr)\}/u.test(out), `${lang}: unreplaced placeholder in "${out}"`);
  }

  // Fallback without full detail delimiters must not leak placeholder tokens
  for (const lang of ['en', 'ja', 'ko', 'ru', 'la']) {
    const fallbackOut = translateServerMessage(lang, '更新失败且回滚失败');
    assert.ok(!/\{(?:backupDir|err|rollbackErr)\}/u.test(fallbackOut), `${lang}: placeholder leaked in "${fallbackOut}"`);
  }
});

test('all 6 locales have 466 keys and translateServerMessage maps config-locked and plain-language overlap errors', async () => {
  const raw = '当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务';
  const expectedKeys = [
    'errConfigLockedWhileRunning',
    'runningLockBanner',
    'goToActiveRuns',
    'tabNavLabel',
    'toastImportOkWithWarnings',
    'errUpdaterReadonlyRoot',
    'errUpdaterLockBusy',
    'updaterLogTriggerSyncWarn',
    'testingKey',
    'toastKeyTestOkCliMissing',
    'copyBaseUrl',
    'toastBaseUrlCopied',
    'toastBaseUrlEmpty',
  ];
  const expectedErr = {
    zh: '当前有任务运行中，暂不可修改相关配置，请等待任务完成或先中止任务',
    en: 'Tasks are currently running. Wait for them to finish or cancel them before editing settings.',
    ja: 'タスク実行中のため設定を変更できません。完了を待つか中止してから操作してください。',
    ko: '작업이 실행 중이므로 설정을 변경할 수 없습니다. 완료를 기다리거나 중지한 뒤 다시 시도하세요.',
    ru: 'Сейчас выполняются задачи. Дождитесь их завершения или отмените перед изменением настроек.',
    la: 'Opera nunc currunt. Exspecta dum finiantur aut ea abrumpe antequam configurationem mutes.',
  };

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    assert.equal(Object.keys(dict).length, 632, `${lang}.json must have exactly 632 keys`);
    for (const k of expectedKeys) {
      assert.ok(typeof dict[k] === 'string' && dict[k].trim().length > 0, `${lang}.json missing ${k}`);
    }
    assert.equal(translateServerMessage(lang, raw), expectedErr[lang], `${lang}: config lock translation mismatch`);
    assert.equal(
      translateServerMessage(lang, '数据目录与插件安装目录重叠，已阻止本次更新以避免误删数据。'),
      lang === 'zh'
        ? '数据目录与插件安装目录重叠，已阻止本次更新以避免误删数据。'
        : dict.errUpdaterDataDirOverlap,
    );
    assert.equal(
      /\bdataDir\b|\bpluginRoot\b/u.test(dict.errUpdaterDataDirOverlap),
      false,
      `${lang}: errUpdaterDataDirOverlap must not expose internal variable names`,
    );
    assert.equal(
      /CLI overage/iu.test(dict.agyAllowCreditOveragesHint),
      false,
      `${lang}: agyAllowCreditOveragesHint must not expose CLI overage jargon`,
    );
  }
});

test('Round 1 translateServerMessage preserves rollback failures, multiline errors, duplicate names, and semver build metadata', () => {
  const rb = translateServerMessage(
    'en',
    '更新失败且回滚失败（已保留备份目录：/tmp/bak）：备份当前插件目录失败 | 回滚错误：EACCES',
  );
  assert.ok(rb.includes('/tmp/bak'), `expected backup dir preserved: ${rb}`);
  assert.ok(rb.includes('EACCES'), `expected rollback error preserved: ${rb}`);

  const ml = translateServerMessage('en', '更新失败：line1\nline2');
  assert.equal(ml.startsWith('更新失败：'), false, `expected multiline error translated: ${ml}`);
  assert.ok(ml.includes('line1') && ml.includes('line2'), `expected multiline content preserved: ${ml}`);

  const dup = translateServerMessage('en', '渠道名称「不可删除」已存在，请使用其他名称');
  assert.equal(dup.includes('Antigravity'), false, `duplicate name must not be hijacked: ${dup}`);
  assert.ok(dup.includes('不可删除'), `expected conflicting name preserved: ${dup}`);

  const dl = translateServerMessage('en', '发现新版本 v1.4.0-beta.1+build.2，正在下载 pkg.zip...');
  assert.ok(dl.includes('1.4.0-beta.1+build.2'), `expected build metadata preserved: ${dl}`);
  assert.ok(dl.includes('pkg.zip'), `expected asset name preserved: ${dl}`);
});

test('Round 2 i18n: zh English-origin errors, hijacking order, update prefix preservation, jargon removal, and CLI lock banner', async () => {
  assert.equal(
    translateServerMessage('zh', 'Another update is already running (update lock busy after 800ms). Please try again later.'),
    '另一个更新任务正在进行中，请稍后重试',
  );
  assert.equal(translateServerMessage('zh', 'API Key is too short.'), 'API Key 长度过短');
  assert.equal(translateServerMessage('zh', 'Path must be an absolute path.'), '自定义路径必须为绝对路径');
  assert.equal(
    translateServerMessage('zh', 'Custom providers cannot bind the built-in opencode subscription CLI.'),
    '自定义按量渠道不可绑定内置 OpenCode 订阅 CLI',
  );
  assert.equal(
    translateServerMessage('zh', 'This API Key already exists (MainKey).'),
    '该 API Key 已存在（MainKey）',
  );

  const dupBase = translateServerMessage('en', '渠道名称「Base URL 格式无效」已存在，请使用其他名称');
  assert.ok(dupBase.includes('already exists'), `duplicate provider name hijacked: ${dupBase}`);

  const dupTrig = translateServerMessage('en', '触发词「Antigravity 为内置唯一渠道」已存在');
  assert.ok(dupTrig.toLowerCase().includes('trigger'), `duplicate trigger hijacked: ${dupTrig}`);

  const updFail = translateServerMessage('en', '更新失败：下载更新包失败 (HTTP 502)');
  assert.ok(updFail.startsWith('Update failed:'), `update failed prefix dropped: ${updFail}`);

  for (const lang of ['zh', 'en', 'ja', 'ko', 'ru', 'la']) {
    const dict = JSON.parse(await readFile(join(localesDir, `${lang}.json`), 'utf8'));
    assert.match(dict.runningLockBanner, /CLI/u, `${lang}: runningLockBanner must mention CLI`);
    assert.equal(/配额桶|quota buckets|reserve gate/iu.test(dict.agyAuthGeminiApiKeyNote), false, `${lang}: jargon in agyAuthGeminiApiKeyNote`);
  }
  const en = JSON.parse(await readFile(join(localesDir, 'en.json'), 'utf8'));
  const ja = JSON.parse(await readFile(join(localesDir, 'ja.json'), 'utf8'));
  const ko = JSON.parse(await readFile(join(localesDir, 'ko.json'), 'utf8'));
  assert.equal(en.runModeBadgeEnsemble, 'Compare');
  assert.equal(ja.agyAllowCreditOveragesLabel.includes('予約しきい値'), false);
  assert.equal(ko.agyAllowCreditOveragesLabel.includes('예약 임계값'), false);
  assert.equal(ja.routingModeRace.includes('競速'), false);
  assert.equal(ko.routingModeRace.includes('경속'), false);

  // Round 10: English-origin server errors & warnings translate cleanly in zh
  assert.equal(
    translateServerMessage('zh', 'OpenCode Go is a single official subscription channel and cannot be added more than once.'),
    'OpenCode Go 为单一官方订阅渠道，不可重复添加',
  );
  assert.equal(
    translateServerMessage('zh', 'Windows path contains invalid trailing dot/space or alternate data stream.'),
    '自定义路径格式无效或包含不允许的字符',
  );
  assert.equal(
    translateServerMessage('zh', 'Each provider supports at most 20 API keys.'),
    '每个渠道最多支持添加 20 把 API Key',
  );
  assert.equal(
    translateServerMessage('zh', 'No active run with id r-123.'),
    '当前没有正在运行的任务',
  );
  assert.match(
    translateServerMessage('zh', 'Logger reconfiguration failed: bad dir'),
    /^日志设置更新失败：/u,
  );
  assert.match(
    translateServerMessage('zh', 'Post-import log rotation failed: disk full'),
    /^导入后日志清理失败：/u,
  );
  assert.match(
    translateServerMessage('zh', 'Trigger synchronization failed: EACCES'),
    /^触发词同步失败：/u,
  );
});

test('install-time client locale resolution matches all 6 supported languages and falls back to English', async () => {
  assert.equal(DEFAULT_FALLBACK_LANGUAGE, 'en');

  // Supported BCP 47 & POSIX tags map to the corresponding plugin language
  const supportedCases = [
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['zh-Hans', 'zh'],
    ['zh-Hans-CN', 'zh'],
    ['zh-TW', 'zh'],
    ['zh-Hant-HK', 'zh'],
    ['zh_CN.UTF-8', 'zh'],
    ['cmn-Hans-CN', 'zh'],
    ['en', 'en'],
    ['en-US', 'en'],
    ['en_GB.UTF-8', 'en'],
    ['ko', 'ko'],
    ['ko-KR', 'ko'],
    ['ko_KR.UTF-8', 'ko'],
    ['ja', 'ja'],
    ['ja-JP', 'ja'],
    ['ja_JP.UTF-8', 'ja'],
    ['ru', 'ru'],
    ['ru-RU', 'ru'],
    ['ru_RU.UTF-8', 'ru'],
    ['la', 'la'],
    ['la-VA', 'la'],
  ];
  for (const [raw, expected] of supportedCases) {
    const parsed = parseLocaleTag(raw);
    assert.ok(parsed, `expected "${raw}" to parse as a valid locale`);
    assert.equal(parsed.matched, expected, `expected matched="${expected}" for "${raw}"`);
    assert.equal(parsed.resolved, expected, `expected resolved="${expected}" for "${raw}"`);
    assert.equal(resolveUiLanguageFromLocale(raw), expected);
  }

  // Valid client locales not shipped by the plugin MUST fall back to English ('en')
  for (const unsupported of ['fr', 'fr-FR', 'de-DE', 'es-ES', 'es-419', 'pt-BR', 'vi-VN', 'hi-IN', 'ar-SA', 'th-TH', 'it-IT']) {
    const parsed = parseLocaleTag(unsupported);
    assert.ok(parsed, `expected "${unsupported}" to parse as a valid locale`);
    assert.equal(parsed.matched, null, `expected unsupported "${unsupported}" to have matched=null`);
    assert.equal(parsed.resolved, 'en', `expected unsupported "${unsupported}" to fall back to "en"`);
    assert.equal(resolveUiLanguageFromLocale(unsupported), 'en');
  }

  // Empty, malformed, and POSIX placeholder tags return null and default to English ('en')
  for (const emptyOrPosix of ['', '   ', null, undefined, 'C', 'C.UTF-8', 'POSIX', 'und', 'zh-$$$']) {
    assert.equal(parseLocaleTag(emptyOrPosix), null, `expected "${String(emptyOrPosix)}" to be ignored`);
    assert.equal(resolveUiLanguageFromLocale(emptyOrPosix), 'en');
  }

  // pickFirstValidLocale stops at the first valid client locale even if unsupported (so French -> 'en', never falls through to secondary 'zh-CN')
  assert.equal(pickFirstValidLocale('fr-FR', ['zh-CN', 'en-US']), 'fr-FR');
  assert.equal(resolveUiLanguageFromLocale(pickFirstValidLocale('fr-FR', ['zh-CN'])), 'en');
  assert.equal(pickFirstValidLocale('', 'C.UTF-8', ['ja-JP', 'en-US']), 'ja-JP');
  assert.equal(pickFirstValidLocale('', 'POSIX', ['und']), '');

  // detectServerInitialLanguage follows env precedence, ignores POSIX C overrides, and defaults to 'en'
  assert.equal(detectServerInitialLanguage({ env: { LC_ALL: 'ja_JP.UTF-8', LANG: 'zh_CN.UTF-8' } }), 'ja');
  assert.equal(detectServerInitialLanguage({ env: { LC_MESSAGES: 'ko_KR.UTF-8', LANG: 'zh_CN.UTF-8' } }), 'ko');
  assert.equal(detectServerInitialLanguage({ env: { LANG: 'ru_RU.UTF-8' } }), 'ru');
  assert.equal(detectServerInitialLanguage({ env: { LANG: 'fr_FR.UTF-8' } }), 'en');
  assert.equal(detectServerInitialLanguage({ env: { LANG: 'C.UTF-8', LANGUAGE: 'zh_CN:en_US' } }), 'zh');
  assert.equal(detectServerInitialLanguage({ env: { LANG: 'C.UTF-8' }, intlLocale: 'zh-CN' }), 'en');
  assert.equal(detectServerInitialLanguage({ env: {}, intlLocale: 'ko-KR' }), 'ko');
  assert.equal(detectServerInitialLanguage({ env: {}, intlLocale: 'de-DE' }), 'en');
  assert.equal(detectServerInitialLanguage({ env: {}, intlLocale: '' }), 'en');

  // Unknown language fallback in i18n helpers defaults to English
  assert.equal(getHtmlLang('fr'), 'en');
  assert.equal(getLocalizedLanguageName('fr', 'ja'), 'Japanese');
  assert.equal(t('fr', 'langCurrentBadge'), 'Active');

  // UI app.js wires hostContext.locale detection on boot & hostContextChanged
  const appSource = await readUiAppSource();
  assert.match(appSource, /function detectClientLocaleFromContext\(/u);
  assert.match(appSource, /function maybeSyncClientLocale\(/u);
  assert.match(appSource, /computeClientLocaleTransition/u);
  assert.match(appSource, /pendingClientLocaleSync/u);
  assert.match(appSource, /languagechange/u);
  assert.match(appSource, /visibilitychange/u);
  assert.match(appSource, /ctx\?\.locale/u);
  assert.match(appSource, /clientLocale:\s*clientLocaleInfo\.locale/u);
  assert.match(appSource, /clientLocaleSource:\s*clientLocaleInfo\.source/u);
});

test('computeClientLocaleTransition handles canonical tags, live client changes, fallback to en, and manual baseline preservation', () => {
  assert.equal(parseLocaleTag('zh_CN.UTF-8')?.canonical, 'zh-cn');
  assert.equal(parseLocaleTag('ja-JP')?.canonical, 'ja-jp');
  assert.equal(parseLocaleTag('FR_fr@euro')?.canonical, 'fr-fr');

  // pending -> host
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'en', uiLanguageSource: 'pending', lastClientLocale: '' }, parseLocaleTag('ja-JP'), 'host'),
    { uiLanguage: 'ja', uiLanguageSource: 'auto', lastClientLocale: 'ja-jp' },
  );
  // pending -> browser
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'en', uiLanguageSource: 'pending', lastClientLocale: '' }, parseLocaleTag('ko-KR'), 'browser'),
    { uiLanguage: 'ko', uiLanguageSource: 'auto_browser', lastClientLocale: 'ko-kr' },
  );

  // auto_browser unchanged browser -> null; changed browser -> update; host -> upgrade to auto
  assert.equal(
    computeClientLocaleTransition({ uiLanguage: 'ko', uiLanguageSource: 'auto_browser', lastClientLocale: 'ko-kr' }, parseLocaleTag('ko_KR.UTF-8'), 'browser'),
    null,
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'ko', uiLanguageSource: 'auto_browser', lastClientLocale: 'ko-kr' }, parseLocaleTag('fr-FR'), 'browser'),
    { uiLanguage: 'en', uiLanguageSource: 'auto_browser', lastClientLocale: 'fr-fr' },
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'en', uiLanguageSource: 'auto_browser', lastClientLocale: 'fr-fr' }, parseLocaleTag('ru-RU'), 'host'),
    { uiLanguage: 'ru', uiLanguageSource: 'auto', lastClientLocale: 'ru-ru' },
  );

  // auto: unchanged host -> null; browser ignored; changed host -> sync (unsupported -> en)
  assert.equal(
    computeClientLocaleTransition({ uiLanguage: 'ru', uiLanguageSource: 'auto', lastClientLocale: 'ru-ru' }, parseLocaleTag('ru-RU'), 'host'),
    null,
  );
  assert.equal(
    computeClientLocaleTransition({ uiLanguage: 'ru', uiLanguageSource: 'auto', lastClientLocale: 'ru-ru' }, parseLocaleTag('zh-CN'), 'browser'),
    null,
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'ru', uiLanguageSource: 'auto', lastClientLocale: 'ru-ru' }, parseLocaleTag('vi-VN'), 'host'),
    { uiLanguage: 'en', uiLanguageSource: 'auto', lastClientLocale: 'vi-vn' },
  );

  // user: browser ignored; first host baselines without overriding; unchanged host -> null; changed host -> sync
  assert.equal(
    computeClientLocaleTransition({ uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: '' }, parseLocaleTag('zh-CN'), 'browser'),
    null,
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: '' }, parseLocaleTag('zh-CN'), 'host'),
    { uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: 'zh-cn' },
  );
  assert.equal(
    computeClientLocaleTransition({ uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: 'zh-cn' }, parseLocaleTag('zh-CN'), 'host'),
    null,
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: 'zh-cn' }, parseLocaleTag('ja-JP'), 'host'),
    { uiLanguage: 'ja', uiLanguageSource: 'auto', lastClientLocale: 'ja-jp' },
  );
  assert.deepEqual(
    computeClientLocaleTransition({ uiLanguage: 'la', uiLanguageSource: 'user', lastClientLocale: 'zh-cn' }, parseLocaleTag('de-DE'), 'host'),
    { uiLanguage: 'en', uiLanguageSource: 'auto', lastClientLocale: 'de-de' },
  );
});
