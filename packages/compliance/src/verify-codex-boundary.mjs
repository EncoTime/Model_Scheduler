/**
 * Automated OpenAI Codex compliance & isolation boundary scanner.
 * Ensures packaged `dist/codex/` (and optional `dist/codex-marketplace/`) contains:
 *   - ZERO Antigravity internal RPCs
 *   - ZERO DSH Cordis / ModuleLoader internals
 *   - ZERO OpenCode SDK / plugin internals
 *   - ZERO private `codex/auth.json` credential scraping
 *   - ZERO machine-local absolute paths
 *   - Valid `plugin.json`, `mcp.json`, `hooks/hooks.json`, and `skills/tri-model-workflow/SKILL.md`
 *   - ZERO `app_*` admin tools registered in `server/index.mjs`
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.txt', '.toml', '.yml', '.yaml']);

const REQUIRED_CODEX_FILES = Object.freeze([
  'plugin.json',
  'mcp.json',
  'hooks/hooks.json',
  'server/index.mjs',
  'scripts/hook.mjs',
  'scripts/colab-drive-upload.mjs',
  'scripts/colab-create-runtime.mjs',
  'ui/index.html',
  'ui/console.js',
  'ui/console.css',
  'assets/logo.png',
  'skills/tri-model-workflow/SKILL.md',
]);

export const FORBIDDEN_CODEX_PATTERNS = Object.freeze([
  // AGY internal RPCs & AGY-only artifacts
  { id: 'agy-internal-jetbox', pattern: /\bJetboxWriteState\b/u },
  { id: 'agy-internal-refresh-mcp', pattern: /\bRefreshMcpServers\b/u },
  { id: 'agy-internal-delete-plugin', pattern: /\bDeletePlugin\b/u },
  { id: 'agy-internal-install-custom', pattern: /\bInstallCustomization\b/u },
  { id: 'agy-orchestrator-yield', pattern: /\borchestratorYield\b/u },
  { id: 'agy-release-zip', pattern: /model-scheduler-plugin\.zip/u },
  // DSH-only internals
  { id: 'dsh-register-adapter', pattern: /\bregisterAdapter\b/u },
  { id: 'dsh-backup-format', pattern: /model-scheduler-dsh-backup/u },
  { id: 'dsh-quota-slot', pattern: /\bdshQuota\b/u },
  { id: 'dsh-package-name', pattern: /dsh-model-scheduler/u },
  { id: 'dsh-module-loader', pattern: /window\.__ModuleLoader__/u },
  { id: 'dsh-hmr-reconcile', pattern: /hmr\.reconcileProfile/u },
  { id: 'dsh-plugin-manager-update', pattern: /pluginManager\.updateBundle/u },
  { id: 'dsh-cordis-import', pattern: /@deepseek-ai\/cordis/u },
  { id: 'dsh-css-token', pattern: /--dsw-alias-/u },
  // OpenCode-only internals
  { id: 'opencode-package-name', pattern: /opencode-model-scheduler/u },
  { id: 'opencode-plugin-sdk', pattern: /@opencode\/plugin/u },
  { id: 'opencode-backup-format', pattern: /model-scheduler-opencode-backup/u },
  { id: 'opencode-data-dir-env', pattern: /MODEL_SCHEDULER_OPENCODE_DATA_DIR/u },
  // Pi-only host adapter internals
  { id: 'pi-package-name', pattern: /pi-model-scheduler/u },
  { id: 'pi-backup-format', pattern: /model-scheduler-pi-backup/u },
  { id: 'pi-data-dir-env', pattern: /MODEL_SCHEDULER_PI_DATA_DIR/u },
  // Hermes-only host adapter internals
  { id: 'hermes-package-name', pattern: /hermes-model-scheduler/u },
  { id: 'hermes-backup-format', pattern: /model-scheduler-hermes-backup/u },
  { id: 'hermes-data-dir-env', pattern: /MODEL_SCHEDULER_HERMES_DATA_DIR/u },
  { id: 'hermes-config-sync', pattern: /hermes-config-sync|\bsyncHermesHostConfig\b|\brestoreHermesHostConfig\b/u },
  // Private Codex auth & session transcript scraping
  { id: 'codex-auth-json-scrape', pattern: /\.codex[\\/]auth\.json/u },
  { id: 'codex-sessions-scrape', pattern: /\.codex[\\/](?:sessions|history\.jsonl)\b/u },
  { id: 'host-transcript-scrape', pattern: /transcript(?:_full)?\.jsonl\b/u },
  { id: 'agy-brain-dir-scrape', pattern: /\.gemini[\\/]antigravity[\\/]brain\b/u },
  { id: 'vscode-state-db-scrape', pattern: /\bstate\.vscdb\b/u },
  // Machine-local absolute path leaks
  { id: 'leak-macos-users', pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-macos-volumes', pattern: /\/Volumes\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-win-users', pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[A-Za-z0-9._-]+(?:\\\\|\\|\/)/iu },
]);

async function collectTextFiles(dir, out = [], violations = [], rootDir = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      violations.push(`${relative(rootDir, full)}: forbidden symlink in packaged Codex bundle`);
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

async function validateCodexPluginDir(pluginDir, prefix, violations) {
  for (const relReq of REQUIRED_CODEX_FILES) {
    if (!existsSync(join(pluginDir, relReq))) {
      violations.push(`${prefix}${relReq} is missing`);
    }
  }

  const pluginJsonPath = join(pluginDir, 'plugin.json');
  if (!existsSync(pluginJsonPath)) {
    violations.push(`${prefix}plugin.json is missing`);
  } else {
    const pj = JSON.parse(await readFile(pluginJsonPath, 'utf8'));
    if (pj.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json') {
      violations.push(`${prefix}plugin.json: invalid or missing $schema`);
    }
    if (!pj.name || !pj.version) {
      violations.push(`${prefix}plugin.json: missing name or version`);
    }
    if (pj.extensions?.['com.openai']?.requires_local_executor !== true) {
      violations.push(`${prefix}plugin.json: expected extensions["com.openai"].requires_local_executor = true`);
    }
  }

  const mcpJsonPath = join(pluginDir, 'mcp.json');
  if (!existsSync(mcpJsonPath)) {
    violations.push(`${prefix}mcp.json is missing`);
  } else {
    const mj = JSON.parse(await readFile(mcpJsonPath, 'utf8'));
    if (mj.$schema !== 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json') {
      violations.push(`${prefix}mcp.json: invalid or missing $schema`);
    }
    if (mj.mcpServers?.['model-scheduler']?.type !== 'stdio') {
      violations.push(`${prefix}mcp.json: missing stdio model-scheduler server entry`);
    }
  }

  const hooksPath = join(pluginDir, 'hooks', 'hooks.json');
  if (!existsSync(hooksPath)) {
    violations.push(`${prefix}hooks/hooks.json is missing`);
  } else {
    const hj = JSON.parse(await readFile(hooksPath, 'utf8'));
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse']) {
      if (!Array.isArray(hj.hooks?.[ev]) || hj.hooks[ev].length === 0) {
        violations.push(`${prefix}hooks/hooks.json: missing hook event "${ev}"`);
      }
    }
  }

  if (!existsSync(join(pluginDir, 'skills', 'tri-model-workflow', 'SKILL.md'))) {
    violations.push(`${prefix}skills/tri-model-workflow/SKILL.md is missing`);
  }

  const serverPath = join(pluginDir, 'server', 'index.mjs');
  if (!existsSync(serverPath)) {
    violations.push(`${prefix}server/index.mjs is missing`);
  } else {
    const serverSrc = await readFile(serverPath, 'utf8');
    if (/\.(?:registerTool|tool)\(\s*["'`]app_/u.test(serverSrc)) {
      violations.push(`${prefix}server/index.mjs: forbidden app_* tool registered via registerTool()/tool()`);
    }
    if (/\bname\s*:\s*["'`]app_[a-z0-9_]+["'`]\s*,\s*description\s*:/iu.test(serverSrc)) {
      violations.push(`${prefix}server/index.mjs: forbidden app_* tool definition exposed to model catalog`);
    }
  }
}

export async function verifyCodexBoundary({
  distCodexDir = join(repoRoot, 'dist', 'codex'),
  marketplaceDir = '',
} = {}) {
  if (!existsSync(distCodexDir)) {
    throw new Error(`Codex dist directory not found: ${distCodexDir}`);
  }
  const violations = [];
  const files = await collectTextFiles(distCodexDir, [], violations, distCodexDir);

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distCodexDir, file);
    for (const rule of FORBIDDEN_CODEX_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
  }

  await validateCodexPluginDir(distCodexDir, '', violations);

  if (marketplaceDir) {
    const mktAllFiles = await collectTextFiles(marketplaceDir, [], violations, marketplaceDir);
    for (const mFile of mktAllFiles) {
      const mContent = await readFile(mFile, 'utf8');
      const mRel = relative(marketplaceDir, mFile);
      for (const rule of FORBIDDEN_CODEX_PATTERNS) {
        const m = rule.pattern.exec(mContent);
        if (m) {
          violations.push(`${mRel}: matched forbidden rule "${rule.id}" (${m[0]})`);
        }
      }
    }

    const mktPath = join(marketplaceDir, '.agents', 'plugins', 'marketplace.json');
    if (!existsSync(mktPath)) {
      violations.push('.agents/plugins/marketplace.json is missing');
    } else {
      const mktRaw = await readFile(mktPath, 'utf8');
      try {
        const mkt = JSON.parse(mktRaw);
        const plugins = Array.isArray(mkt?.plugins) ? mkt.plugins : [];
        const entry = plugins.find((p) => p && p.name === 'model-scheduler');
        if (!entry) {
          violations.push('.agents/plugins/marketplace.json: missing model-scheduler entry');
        } else {
          const srcPath = typeof entry.source === 'string' ? entry.source : entry.source?.path;
          if (srcPath !== './plugins/model-scheduler') {
            violations.push(`.agents/plugins/marketplace.json: unexpected plugin source "${srcPath || ''}"`);
          }
        }
      } catch {
        violations.push('.agents/plugins/marketplace.json: invalid JSON');
      }
    }
    const mktPluginDir = join(marketplaceDir, 'plugins', 'model-scheduler');
    if (!existsSync(mktPluginDir)) {
      violations.push('plugins/model-scheduler is missing inside Codex marketplace directory');
    } else if (resolve(mktPluginDir) !== resolve(distCodexDir)) {
      await validateCodexPluginDir(mktPluginDir, 'plugins/model-scheduler/', violations);
    }
  }

  if (violations.length > 0) {
    throw new Error(`Codex boundary verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, scannedFiles: files.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const marketplaceDir = process.argv[3] ? resolve(process.argv[3]) : '';
  const res = await verifyCodexBoundary({
    ...(dir ? { distCodexDir: dir } : {}),
    ...(marketplaceDir ? { marketplaceDir } : {}),
  });
  console.log(`Codex boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
}
