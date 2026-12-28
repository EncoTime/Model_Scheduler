/**
 * Parameterized 6-locale completeness, placeholder parity, and forbidden-jargon validator.
 * Supports both standalone `localesDir` and layered `{ coreDir, overlayDir }` merging (Phase 2).
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const DEFAULT_FORBIDDEN_SUBSTRINGS = Object.freeze([]);

function extractPlaceholders(str) {
  return [...new Set(String(str).match(/\{[A-Za-z0-9_]+\}/gu) || [])].sort().join(',');
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

export async function loadMergedLocaleDict(lang, { localesDir, coreDir, overlayDir } = {}) {
  if (coreDir) {
    const corePath = join(coreDir, `${lang}.json`);
    const coreDict = existsSync(corePath) ? await readJson(corePath) : {};
    const overlayPath = overlayDir ? join(overlayDir, `${lang}.json`) : '';
    const overlayDict = overlayPath && existsSync(overlayPath) ? await readJson(overlayPath) : {};
    return { ...coreDict, ...overlayDict };
  }
  return readJson(join(localesDir, `${lang}.json`));
}

export async function verifyLocales({
  localesDir = join(repoRoot, 'adapters', 'dsh', 'src', 'client', 'locales'),
  coreDir = '',
  overlayDir = '',
  baseLang = 'zh',
  forbiddenSubstrings = DEFAULT_FORBIDDEN_SUBSTRINGS,
} = {}) {
  const indexPath = coreDir
    ? join(coreDir, 'index.json')
    : join(localesDir, 'index.json');
  const index = await readJson(indexPath);
  const langIds = index.languages.map((l) => l.id);
  const baseDict = await loadMergedLocaleDict(baseLang, { localesDir, coreDir, overlayDir });
  const baseKeys = Object.keys(baseDict);
  const errors = [];

  for (const lang of langIds) {
    const dict = await loadMergedLocaleDict(lang, { localesDir, coreDir, overlayDir });
    for (const k of baseKeys) {
      const val = dict[k];
      if (!Object.hasOwn(dict, k) || typeof val !== 'string' || !val.trim()) {
        errors.push(`${lang}.json missing/empty key "${k}"`);
        continue;
      }
      const expVars = extractPlaceholders(baseDict[k]);
      const gotVars = extractPlaceholders(val);
      if (expVars !== gotVars) {
        errors.push(`${lang}.json["${k}"] placeholder mismatch (expected "${expVars}", got "${gotVars}")`);
      }
      for (const bad of forbiddenSubstrings) {
        if (bad && val.includes(bad)) {
          errors.push(`${lang}.json["${k}"] contains forbidden term "${bad}"`);
        }
      }
    }
    for (const k of Object.keys(dict)) {
      if (!Object.hasOwn(baseDict, k)) {
        errors.push(`${lang}.json has extra key "${k}"`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Locale validation failed:\n  - ${errors.slice(0, 30).join('\n  - ')}`);
  }
  return { langCount: langIds.length, keyCount: baseKeys.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const localesDir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const info = await verifyLocales(localesDir ? { localesDir } : {});
  console.log(`Locales OK: ${info.langCount} languages x ${info.keyCount} keys (0 missing)`);
}
