import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');

export const UI_TAB_MODULE_FILES = Object.freeze([
  'src/ui/tabs/language.js',
  'src/ui/tabs/routing.js',
  'src/ui/tabs/colab.js',
  'src/ui/tabs/backup.js',
  'src/ui/tabs/providers.js',
  'src/ui/tabs/keys.js',
  'src/ui/tabs/clis.js',
  'src/ui/tabs/triggers.js',
  'src/ui/tabs/runs.js',
]);

export const UI_SOURCE_FILES = Object.freeze(['src/ui/app.js', ...UI_TAB_MODULE_FILES]);
export const UI_STYLE_FILES = Object.freeze([
  'adapters/agy/src/ui/tokens.css',
  'packages/ui/src/styles/base.css',
]);

export async function readUiAppSource() {
  const parts = await Promise.all(
    UI_SOURCE_FILES.map((rel) => readFile(join(repoRoot, rel), 'utf8')),
  );
  return parts.join('\n\n');
}

export function readUiAppSourceSync() {
  return UI_SOURCE_FILES.map((rel) => readFileSync(join(repoRoot, rel), 'utf8')).join('\n\n');
}

export async function readUiStylesSource() {
  const parts = await Promise.all(
    UI_STYLE_FILES.map((rel) => readFile(join(repoRoot, rel), 'utf8')),
  );
  return parts.join('\n\n');
}

export function readUiStylesSourceSync() {
  return UI_STYLE_FILES.map((rel) => readFileSync(join(repoRoot, rel), 'utf8')).join('\n\n');
}

export async function readAgyLocaleIndex() {
  const raw = await readFile(join(repoRoot, 'packages', 'ui', 'src', 'locales-core', 'index.json'), 'utf8');
  return JSON.parse(raw);
}

export async function readAgyLocaleDict(lang) {
  const [coreRaw, overlayRaw] = await Promise.all([
    readFile(join(repoRoot, 'packages', 'ui', 'src', 'locales-core', `${lang}.json`), 'utf8'),
    readFile(join(repoRoot, 'adapters', 'agy', 'src', 'ui', 'locales-overlay', `${lang}.json`), 'utf8'),
  ]);
  return { ...JSON.parse(coreRaw), ...JSON.parse(overlayRaw) };
}
