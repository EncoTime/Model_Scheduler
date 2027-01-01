/**
 * Automated Antigravity Marketplace & compliance boundary scanner.
 * Ensures the packaged `dist/plugin/` bundle contains ZERO DSH-only code,
 * ZERO internal host RPC references, and ZERO machine-local absolute paths.
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.txt', '.yml', '.yaml']);

const REQUIRED_AGY_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'server/index.mjs',
  'ui/app.html',
  'scripts/trigger-hook.mjs',
  'scripts/colab-drive-upload.mjs',
  'scripts/colab-create-runtime.mjs',
  'skills/tri-model-workflow/SKILL.md',
]);

export const FORBIDDEN_AGY_PATTERNS = Object.freeze([
  // DSH-only direct main-chat takeover & host internals (05-spec A1/A2/A5)
  { id: 'dsh-register-adapter', pattern: /\bregisterAdapter\b/u },
  { id: 'dsh-workflow-enabled', pattern: /\bworkflowEnabled\b/u },
  { id: 'dsh-routing-direct', pattern: /routing\.direct\b/u },
  { id: 'direct-model-enabled', pattern: /\bdirectModelEnabled\b/u },
  { id: 'direct-gateway-server', pattern: /\bDirectGatewayServer\b/u },
  { id: 'direct-gateway-pkg', pattern: /direct-gateway/u },
  { id: 'direct-gateway-state', pattern: /\bdirectGateway\b/u },
  { id: 'direct-gateway-endpoint', pattern: /app_direct_gateway_/u },
  { id: 'direct-llm-stream', pattern: /llm-stream/u },
  { id: 'direct-llm-adapter', pattern: /llm-adapter/u },
  // Direct main-chat token recording & AGY main-chat transcript/DB probing bans
  { id: 'direct-chat-stats-recorder', pattern: /\brecordChatTokenUsage\b|\bbuildChatTokenEvent\b/u },
  { id: 'direct-chat-run-recorder', pattern: /\brecordChatRun\b|\bbuildChatRunRecord\b/u },
  { id: 'agy-ui-source-filter-enabled', pattern: /\bsupportsSourceFilter\s*:\s*(?:true|!0)\b/u },
  { id: 'agy-ui-chat-traces-enabled', pattern: /\bsupportsChatTraces\s*:\s*(?:true|!0)\b/u },
  { id: 'agy-ui-window-open', pattern: /\bwindow\.open\s*\(/u },
  { id: 'agy-transcript-scrape', pattern: /transcript(?:_full)?\.jsonl\b/u },
  { id: 'agy-brain-dir-scrape', pattern: /\.gemini[\\/]antigravity[\\/]brain\b/u },
  { id: 'agy-vscode-db-scrape', pattern: /\bstate\.vscdb\b|globalStorage[\\/]/u },
  { id: 'agy-conversations-api-scrape', pattern: /\/api\/conversations\b|conversations[\\/]index\.json/u },
  { id: 'codex-config-sync', pattern: /codex-config-sync|\bsyncCodexHostConfig\b|\brestoreCodexHostConfig\b/u },
  { id: 'hermes-config-sync', pattern: /hermes-config-sync|\bsyncHermesHostConfig\b|\brestoreHermesHostConfig\b/u },
  { id: 'dsh-package-name', pattern: /dsh-model-scheduler/u },
  { id: 'dsh-backup-format', pattern: /model-scheduler-dsh-backup/u },
  { id: 'dsh-quota-slot', pattern: /\bdshQuota\b/u },
  { id: 'dsh-hmr-reconcile', pattern: /hmr\.reconcileProfile/u },
  { id: 'dsh-plugin-manager-update', pattern: /pluginManager\.updateBundle/u },
  { id: 'dsh-css-token', pattern: /--dsw-alias-/u },
  { id: 'dsh-module-loader', pattern: /window\.__ModuleLoader__/u },
  // OpenCode-only adapter & runtime internals
  { id: 'opencode-package-name', pattern: /opencode-model-scheduler/u },
  { id: 'opencode-backup-format', pattern: /model-scheduler-opencode-backup/u },
  { id: 'opencode-plugin-sdk', pattern: /@opencode\/plugin/u },
  { id: 'opencode-data-dir-env', pattern: /MODEL_SCHEDULER_OPENCODE_DATA_DIR/u },
  // Codex-only adapter & runtime internals
  { id: 'codex-package-name', pattern: /codex-model-scheduler/u },
  { id: 'codex-backup-format', pattern: /model-scheduler-codex-backup/u },
  { id: 'codex-data-dir-env', pattern: /MODEL_SCHEDULER_CODEX_DATA_DIR/u },
  { id: 'codex-quota-slot', pattern: /\bcodexQuota\b/u },
  { id: 'codex-quota-endpoint', pattern: /\bapp_refresh_codex_quota\b/u },
  { id: 'codex-quota-fetcher', pattern: /\bfetchCodexAccountQuota\b/u },
  // Pi-only host adapter & runtime internals
  { id: 'pi-package-name', pattern: /pi-model-scheduler/u },
  { id: 'pi-backup-format', pattern: /model-scheduler-pi-backup/u },
  { id: 'pi-data-dir-env', pattern: /MODEL_SCHEDULER_PI_DATA_DIR/u },
  // Hermes-only host adapter internals
  { id: 'hermes-package-name', pattern: /hermes-model-scheduler/u },
  { id: 'hermes-backup-format', pattern: /model-scheduler-hermes-backup/u },
  { id: 'hermes-data-dir-env', pattern: /MODEL_SCHEDULER_HERMES_DATA_DIR/u },
  // Restricted internal Antigravity host RPCs
  { id: 'agy-internal-jetbox', pattern: /\bJetboxWriteState\b/u },
  { id: 'agy-internal-refresh-mcp', pattern: /\bRefreshMcpServers\b/u },
  { id: 'agy-internal-delete-plugin', pattern: /\bDeletePlugin\b/u },
  { id: 'agy-internal-install-custom', pattern: /\bInstallCustomization\b/u },
  // Machine-local absolute path leaks (open-source redaction)
  { id: 'leak-macos-users', pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-macos-volumes', pattern: /\/Volumes\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-win-users', pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[A-Za-z0-9._-]+(?:\\\\|\\|\/)/iu },
]);

async function collectTextFiles(dir, out = [], violations = [], rootDir = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      violations.push(`${relative(rootDir, full)}: forbidden symlink in packaged AGY bundle`);
      continue;
    }
    if (entry.isDirectory()) {
      await collectTextFiles(full, out, violations, rootDir);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function extractBalancedObject(src, openBraceIdx) {
  if (openBraceIdx < 0 || src[openBraceIdx] !== '{') return '';
  let depth = 0;
  let quote = null;
  for (let i = openBraceIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && i + 1 < src.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return src.slice(openBraceIdx, i + 1);
      }
    }
  }
  return '';
}

function resolveToolMetaObject(serverSrc, slice) {
  const metaMatch = /_meta\s*:\s*/u.exec(slice);
  if (!metaMatch) return '';
  const valStart = metaMatch.index + metaMatch[0].length;
  if (slice[valStart] === '{') {
    return extractBalancedObject(slice, valStart);
  }
  const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(slice.slice(valStart));
  if (!identMatch) return '';
  const ident = identMatch[1];
  const escIdent = ident.replace(/\$/gu, '\\$');
  const assignRe = new RegExp(`(?:const|let|var|,|;)\\s*${escIdent}\\s*=\\s*\\{`, 'gu');
  let m;
  while ((m = assignRe.exec(serverSrc)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const obj = extractBalancedObject(serverSrc, braceIdx);
    if (obj && /\bvisibility\b/u.test(obj)) return obj;
  }
  return '';
}

function isAppOnlyMetaObject(metaObjText) {
  if (!metaObjText) return false;
  const visMatch = /visibility\s*:\s*\[([^\]]*)\]/u.exec(metaObjText);
  if (!visMatch) return false;
  const arr = visMatch[1];
  if (!/["']app["']/u.test(arr)) return false;
  if (/["']model["']/u.test(arr)) return false;
  return true;
}

export async function verifyAgyBoundary({
  distPluginDir = join(repoRoot, 'dist', 'plugin'),
} = {}) {
  if (!existsSync(distPluginDir)) {
    throw new Error(`AGY dist directory not found: ${distPluginDir}`);
  }
  const violations = [];
  const files = await collectTextFiles(distPluginDir, [], violations, distPluginDir);

  for (const relReq of REQUIRED_AGY_FILES) {
    if (!existsSync(join(distPluginDir, relReq))) {
      violations.push(`${relReq} is missing`);
    }
  }

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distPluginDir, file);
    for (const rule of FORBIDDEN_AGY_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
  }

  // Verify packaged AGY server enforces workflow-only token stats/diagnostics and app-only visibility for all app_* tools
  const serverPath = join(distPluginDir, 'server', 'index.mjs');
  if (existsSync(serverPath)) {
    const serverSrc = await readFile(serverPath, 'utf8');
    const regRe = /registerTool\(\s*["']([^"']+)["']/gu;
    const registrations = [];
    let regMatch;
    while ((regMatch = regRe.exec(serverSrc)) !== null) {
      registrations.push({ name: regMatch[1], index: regMatch.index });
    }
    const toolSlices = new Map();
    for (let i = 0; i < registrations.length; i++) {
      const start = registrations[i].index;
      const end = i + 1 < registrations.length ? registrations[i + 1].index : serverSrc.length;
      toolSlices.set(registrations[i].name, serverSrc.slice(start, end));
    }
    for (const required of ['app_get_token_stats', 'app_clear_token_stats', 'app_get_diagnostics', 'app_get_runs', 'app_get_logs']) {
      if (!toolSlices.has(required)) {
        violations.push(`server/index.mjs: missing expected app-only tool ${required}`);
      }
    }
    for (const [toolName, slice] of toolSlices.entries()) {
      if (toolName.startsWith('app_')) {
        const metaObjText = resolveToolMetaObject(serverSrc, slice);
        if (!isAppOnlyMetaObject(metaObjText)) {
          violations.push(
            `server/index.mjs: ${toolName} must declare app-only _meta visibility (["app"] without "model")`,
          );
        }
      }
    }
    const statsSlice = toolSlices.get('app_get_token_stats') || '';
    if (statsSlice && !/source\s*:\s*["']workflow["']/u.test(statsSlice)) {
      violations.push('server/index.mjs: app_get_token_stats must enforce source: "workflow" on AGY');
    }
    if (statsSlice && /stage\s*:\s*[^)\n}]*["']chat["']/u.test(statsSlice)) {
      violations.push('server/index.mjs: app_get_token_stats must not expose stage "chat" on AGY');
    }
    const diagSlice = toolSlices.get('app_get_diagnostics') || '';
    if (diagSlice && !/source\s*:\s*["']workflow["']/u.test(diagSlice)) {
      violations.push('server/index.mjs: app_get_diagnostics must enforce source: "workflow" on AGY');
    }
  }

  // Verify packaged AGY UI carries the mandatory compliance notice explaining why native main-chat usage is excluded
  const uiPath = join(distPluginDir, 'ui', 'app.html');
  if (existsSync(uiPath)) {
    const uiHtml = await readFile(uiPath, 'utf8');
    if (!uiHtml.includes('statsAgyComplianceTip')) {
      violations.push('ui/app.html: missing AGY stats compliance notice key (statsAgyComplianceTip)');
    }
  }

  if (violations.length > 0) {
    throw new Error(`AGY boundary verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, scannedFiles: files.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const res = await verifyAgyBoundary(dir ? { distPluginDir: dir } : {});
  console.log(`AGY boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
}
