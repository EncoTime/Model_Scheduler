/**
 * Static validator enforcing DeepSeek Harness `docs/web-styling.zh.md` rules on client CSS/JS.
 * Parameterized so both shared UI (`packages/ui/styles/base.css`) and adapter bundles can be validated.
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export async function verifyStyleRules({
  cssPath = join(repoRoot, 'adapters', 'dsh', 'src', 'client', 'styles', 'console.css'),
  clientDir = join(repoRoot, 'adapters', 'dsh', 'src', 'client'),
  cssPaths = null,
  clientDirs = null,
} = {}) {
  const targetCssPaths = Array.isArray(cssPaths) && cssPaths.length > 0 ? cssPaths : [cssPath];
  const targetClientDirs = Array.isArray(clientDirs) && clientDirs.length > 0 ? clientDirs : [clientDir];
  const violations = [];

  for (const filePath of targetCssPaths) {
    const css = await readFile(filePath, 'utf8');
    const label = filePath;
    const stripped = css.replace(/\/\*[\s\S]*?\*\//gu, '');

    // 1. Disallow color literals (hex, rgb/rgba/hsl/hsla, literal white/black)
    if (/#[0-9a-fA-F]{3,8}\b/u.test(stripped)) {
      violations.push(`${label} contains hex color literal`);
    }
    if (/\b(?:rgba?|hsla?)\s*\(/iu.test(stripped)) {
      violations.push(`${label} contains rgb()/hsl() color function literal`);
    }
    if (/:\s*(?:white|black)\b/iu.test(stripped)) {
      violations.push(`${label} contains literal white/black color`);
    }

    // 3. Ensure every `:hover` block lives inside `@media (hover: hover)`
    const hoverMediaSpans = [];
    const mediaHoverRe = /@media\s*\(\s*hover\s*:\s*hover\s*\)\s*\{/gu;
    for (const mediaMatch of stripped.matchAll(mediaHoverRe)) {
      const openIdx = mediaMatch.index + mediaMatch[0].length - 1;
      let depth = 0;
      let closeIdx = -1;
      for (let i = openIdx; i < stripped.length; i++) {
        if (stripped[i] === '{') depth++;
        else if (stripped[i] === '}') {
          depth--;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        }
      }
      if (closeIdx !== -1) {
        hoverMediaSpans.push([openIdx, closeIdx]);
      }
    }
    const hoverMatches = [...stripped.matchAll(/:hover\b/gu)];
    const hoverOutside = hoverMatches.some(
      (m) => !hoverMediaSpans.some(([start, end]) => m.index > start && m.index < end),
    );
    if (hoverOutside) {
      violations.push(`${label} has :hover rule outside @media (hover: hover)`);
    }

    // 4. Ensure circular/pill border-radius declarations pair with corner-shape: round
    const blocks = stripped.split('}');
    for (const rawBlock of blocks) {
      if (!rawBlock.includes('{')) continue;
      const [sel, body] = rawBlock.split('{');
      if (
        /border-radius\s*:\s*(?:50%|100%|999px)/iu.test(body || '') &&
        !/corner-shape\s*:\s*round/iu.test(body || '')
      ) {
        violations.push(
          `${label}: selector "${(sel || '').trim()}" uses circular/pill border-radius without corner-shape: round`,
        );
      }
    }

    // 5. Rightmost selector must not end with unkeyed :not(...) / :empty / :has(...)
    const selectorRe = /(^|[{}])\s*([^{}@]+)\{/gu;
    for (const match of stripped.matchAll(selectorRe)) {
      const group = match[2].trim();
      if (!group || group.startsWith('@')) continue;
      for (const part of group.split(',')) {
        const s = part.trim();
        if (/(?:^|\s)(?::not\([^)]*\)|:empty|:has\([^)]*\))+$/u.test(s)) {
          violations.push(`${label}: unkeyed trailing selector "${s}"`);
        }
      }
    }
  }

  // 2. Disallow reading private DSH theme DOM attributes in CSS or JS
  const checkPrivateThemeAttr = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await checkPrivateThemeAttr(full);
      } else if (/\.(?:js|mjs|ts|tsx|css)$/u.test(ent.name)) {
        const text = await readFile(full, 'utf8');
        if (text.includes('data-ds-dark-theme') || text.includes('data-ds-theme-source')) {
          violations.push(`${ent.name} references forbidden private DSH theme attribute`);
        }
      }
    }
  };
  for (const dir of targetClientDirs) {
    await checkPrivateThemeAttr(dir);
  }

  if (violations.length > 0) {
    throw new Error(`DSH style verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, fileCount: targetCssPaths.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cliCss = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const cliDir = process.argv[3] ? resolve(process.argv[3]) : undefined;
  await verifyStyleRules({
    ...(cliCss ? { cssPath: cliCss } : {}),
    ...(cliDir ? { clientDir: cliDir } : {}),
  });
  console.log('DSH style rules OK');
}
