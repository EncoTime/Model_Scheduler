/**
 * Parameterized 6-locale completeness, placeholder parity, and forbidden-jargon validator.
 * Supports both standalone `localesDir` and layered `{ coreDir, overlayDir }` merging.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const DEFAULT_FORBIDDEN_SUBSTRINGS = Object.freeze([
  'PreToolUse',
  'PostToolUse',
  'SessionStart',
  'UserPromptSubmit',
  'run_code_implement',
  'run_detail_plan',
  'poll_scheduler_run',
  'stateEpoch',
  '源码编辑护栏',
]);

function extractPlaceholders(str) {
  return [...new Set(String(str).match(/\{[A-Za-z0-9_]+\}/gu) || [])].sort().join(',');
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

export async function loadMergedLocaleDict(lang, { localesDir, coreDir, overlayDir } = {}) {
  if (coreDir) {
    const corePath = join(coreDir, `${lang}.json`);
    if (!existsSync(corePath)) {
      throw new Error(`Missing core locale file: ${corePath}`);
    }
    const coreDict = await readJson(corePath);
    if (!overlayDir) return coreDict;
    const overlayPath = join(overlayDir, `${lang}.json`);
    if (!existsSync(overlayPath)) {
      throw new Error(`Missing overlay locale file: ${overlayPath}`);
    }
    const overlayDict = await readJson(overlayPath);
    return { ...coreDict, ...overlayDict };
  }
  const fullPath = join(localesDir, `${lang}.json`);
  if (!existsSync(fullPath)) {
    throw new Error(`Missing locale file: ${fullPath}`);
  }
  return readJson(fullPath);
}

export async function verifyLocales({
  localesDir = join(repoRoot, 'packages', 'ui', 'src', 'locales-core'),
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
  if (baseKeys.length === 0) {
    throw new Error(`Locale validation failed: base language "${baseLang}" has 0 keys.`);
  }
  const errors = [];

  for (const lang of langIds) {
    const dict = await loadMergedLocaleDict(lang, { localesDir, coreDir, overlayDir });
    const langForbidden = lang === 'zh' ? [...forbiddenSubstrings, '宿主'] : forbiddenSubstrings;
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
      for (const bad of langForbidden) {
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

  if (overlayDir) {
    const baseOverlay = await readJson(join(overlayDir, `${baseLang}.json`));
    const baseOverlayKeys = Object.keys(baseOverlay);
    for (const lang of langIds) {
      const overlayDict = await readJson(join(overlayDir, `${lang}.json`));
      for (const k of baseOverlayKeys) {
        if (!Object.hasOwn(overlayDict, k)) {
          errors.push(`overlay/${lang}.json missing override key "${k}"`);
        }
      }
      for (const k of Object.keys(overlayDict)) {
        if (!Object.hasOwn(baseOverlay, k)) {
          errors.push(`overlay/${lang}.json has extra override key "${k}"`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Locale validation failed:\n  - ${errors.slice(0, 30).join('\n  - ')}`);
  }
  return { langCount: langIds.length, keyCount: baseKeys.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const localesDir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const info = await verifyLocales(localesDir ? { localesDir } : {});
  console.log(`Locales OK: ${info.langCount} languages x ${info.keyCount} keys (0 missing)`);
}
