import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SUPPORTED_LANGUAGES as SERVER_LANGUAGES } from '../src/server/store.mjs';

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
  const appSource = await readFile(join(rootDir, 'src', 'ui', 'app.js'), 'utf8');
  const referencedKeys = [...new Set([...appSource.matchAll(/\btr\(\s*['"]([A-Za-z0-9_]+)['"]/gu)].map((m) => m[1]))];
  assert.ok(referencedKeys.length > 50);
  const missingInBase = referencedKeys.filter((k) => !(k in baseDict));
  assert.deepEqual(missingInBase, [], `src/ui/app.js references undefined i18n keys: ${missingInBase.join(', ')}`);
});
