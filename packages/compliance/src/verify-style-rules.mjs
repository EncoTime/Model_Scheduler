/**
 * Static validator enforcing DeepSeek Harness `docs/web-styling.zh.md` rules on client CSS/JS.
 * Parameterized so both shared UI (`packages/ui/styles/base.css`) and adapter bundles can be validated.
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function extractCssRuleBlocks(stripped) {
  const blocks = [];
  const stack = [];
  let buf = '';
  let quote = null;
  let parenDepth = 0;

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < stripped.length) {
        buf += stripped[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      buf += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      buf += ch;
      continue;
    }
    if (ch === '{') {
      let splitAt = -1;
      if (stack.length > 0) {
        let localQuote = null;
        let localParen = 0;
        for (let j = 0; j < buf.length; j++) {
          const c = buf[j];
          if (localQuote) {
            if (c === '\\' && j + 1 < buf.length) j++;
            else if (c === localQuote) localQuote = null;
            continue;
          }
          if (c === '"' || c === "'") localQuote = c;
          else if (c === '(') localParen++;
          else if (c === ')' && localParen > 0) localParen--;
          else if (c === ';' && localParen === 0) splitAt = j;
        }
      }
      if (splitAt >= 0) {
        stack[stack.length - 1].ownDecls += buf.slice(0, splitAt + 1);
        buf = buf.slice(splitAt + 1);
      }
      stack.push({ sel: buf.trim(), ownDecls: '' });
      buf = '';
      continue;
    }
    if (ch === '}') {
      if (stack.length > 0) {
        const top = stack.pop();
        top.ownDecls += buf;
        blocks.push({ sel: top.sel, body: top.ownDecls });
      }
      buf = '';
      continue;
    }
    buf += ch;
  }
  return blocks;
}

export async function verifyStyleRules({
  cssPath = join(repoRoot, 'packages', 'ui', 'src', 'styles', 'base.css'),
  clientDir = join(repoRoot, 'packages', 'ui', 'src'),
  cssPaths = null,
  clientDirs = null,
  allowColorLiterals = false,
} = {}) {
  const targetCssPaths = Array.isArray(cssPaths) && cssPaths.length > 0 ? cssPaths : [cssPath];
  const targetClientDirs = Array.isArray(clientDirs) && clientDirs.length > 0 ? clientDirs : [clientDir];
  const violations = [];

  for (const filePath of targetCssPaths) {
    const css = await readFile(filePath, 'utf8');
    const label = filePath;
    const stripped = css.replace(/\/\*[\s\S]*?\*\//gu, '');

    // 1. Disallow color literals inside declaration bodies (hex, rgb/rgba/hsl/hsla, white/black)
    const blocks = extractCssRuleBlocks(stripped);
    for (const { sel, body } of blocks) {
      if (!body.trim()) continue;

      if (!allowColorLiterals) {
        if (/(?:[:(,\s])#[0-9a-fA-F]{3,8}\b/u.test(body)) {
          violations.push(`${label}: selector "${sel}" contains hex color literal`);
        }
        if (/\b(?:rgba?|hsla?)\s*\(/iu.test(body)) {
          violations.push(`${label}: selector "${sel}" contains rgb()/hsl() color function literal`);
        }
        if (/:[^;{}]*\b(?:white|black)\b/iu.test(body)) {
          violations.push(`${label}: selector "${sel}" contains literal white/black color`);
        }
      }

      // 4. Ensure circular/pill border-radius declarations pair with corner-shape: round
      if (
        /border-radius\s*:\s*(?:50%|100%|999px)/iu.test(body) &&
        !/corner-shape\s*:\s*round/iu.test(body)
      ) {
        violations.push(
          `${label}: selector "${sel}" uses circular/pill border-radius without corner-shape: round`,
        );
      }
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
      } else if (/\.(?:js|mjs|ts|tsx|css)$/iu.test(ent.name)) {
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
    throw new Error(`Style verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, fileCount: targetCssPaths.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const rawArgs = process.argv.slice(2);
  const allowColorLiterals = rawArgs.includes('--allow-color-literals');
  const paths = rawArgs.filter((a) => !a.startsWith('--'));
  const cssPaths = [];
  const clientDirs = [];
  for (const p of paths) {
    if (p.toLowerCase().endsWith('.css')) cssPaths.push(resolve(p));
    else clientDirs.push(resolve(p));
  }
  await verifyStyleRules({
    ...(cssPaths.length > 0 ? { cssPaths } : {}),
    ...(clientDirs.length > 0 ? { clientDirs } : {}),
    allowColorLiterals,
  });
  console.log('Style rules OK');
}
