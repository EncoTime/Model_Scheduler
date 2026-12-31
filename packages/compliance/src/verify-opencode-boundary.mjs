/**
 * Automated OpenCode v2 compliance & isolation boundary scanner.
 * Ensures the packaged `dist/opencode/` bundle contains:
 *   - ZERO Antigravity internal RPCs
 *   - ZERO DSH Cordis / ModuleLoader internals
 *   - ZERO private OpenCode auth.json credential scraping
 *   - ZERO `workspace:*` dependencies
 *   - ZERO machine-local absolute paths
 *   - Valid `gui/plugin.toml` contract ("1.22") with minimal capabilities
 *   - ZERO `app_*` admin tools registered in `dist/server.js` model tool definitions
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.txt', '.toml', '.yml', '.yaml']);

const REQUIRED_OPENCODE_FILES = Object.freeze([
  'package.json',
  'dist/server.js',
  'dist/rpc.js',
  'dist/tui.js',
  'dist/colab-drive-upload.mjs',
  'dist/colab-create-runtime.mjs',
  'dist/ui/index.html',
  'dist/ui/console.js',
  'dist/ui/console.css',
  'gui/plugin.toml',
  'gui/init.js',
]);

export const FORBIDDEN_OPENCODE_PATTERNS = Object.freeze([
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
  // Private OpenCode credential scraping / policy tampering / session DB scraping
  { id: 'opencode-auth-json-scrape', pattern: /opencode[\\/]auth\.json/u },
  { id: 'opencode-policy-tamper', pattern: /opencode\.config\.policy/u },
  { id: 'opencode-session-db-scrape', pattern: /opencode[\\/](?:storage|sessions|opencode\.db|db\.sqlite)/u },
  { id: 'host-transcript-scrape', pattern: /transcript(?:_full)?\.jsonl\b/u },
  { id: 'agy-brain-dir-scrape', pattern: /\.gemini[\\/]antigravity[\\/]brain\b/u },
  { id: 'vscode-state-db-scrape', pattern: /\bstate\.vscdb\b/u },
  // Codex-only adapter internals
  { id: 'codex-package-name', pattern: /codex-model-scheduler/u },
  { id: 'codex-backup-format', pattern: /model-scheduler-codex-backup/u },
  { id: 'codex-data-dir-env', pattern: /MODEL_SCHEDULER_CODEX_DATA_DIR/u },
  { id: 'codex-quota-slot', pattern: /\bcodexQuota\b/u },
  { id: 'codex-quota-endpoint', pattern: /\bapp_refresh_codex_quota\b/u },
  { id: 'codex-quota-fetcher', pattern: /\bfetchCodexAccountQuota\b/u },
  // Pi-only host adapter internals
  { id: 'pi-package-name', pattern: /pi-model-scheduler/u },
  { id: 'pi-backup-format', pattern: /model-scheduler-pi-backup/u },
  { id: 'pi-data-dir-env', pattern: /MODEL_SCHEDULER_PI_DATA_DIR/u },
  // Hermes-only host adapter internals
  { id: 'hermes-package-name', pattern: /hermes-model-scheduler/u },
  { id: 'hermes-backup-format', pattern: /model-scheduler-hermes-backup/u },
  { id: 'hermes-data-dir-env', pattern: /MODEL_SCHEDULER_HERMES_DATA_DIR/u },
  { id: 'cross-config-sync', pattern: /codex-config-sync|hermes-config-sync|\bapp_direct_gateway_/u },
  // Machine-local absolute path leaks
  { id: 'leak-macos-users', pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-macos-volumes', pattern: /\/Volumes\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-win-users', pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[A-Za-z0-9._-]+(?:\\\\|\\|\/)/iu },
]);

const ALLOWED_GUI_CAPABILITIES = new Set(['server-rpc', 'embeds']);

async function collectTextFiles(dir, out = [], violations = [], rootDir = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      violations.push(`${relative(rootDir, full)}: forbidden symlink in packaged OpenCode bundle`);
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

export async function verifyOpencodeBoundary({
  distOpencodeDir = join(repoRoot, 'dist', 'opencode'),
} = {}) {
  if (!existsSync(distOpencodeDir)) {
    throw new Error(`OpenCode dist directory not found: ${distOpencodeDir}`);
  }
  const violations = [];
  const files = await collectTextFiles(distOpencodeDir, [], violations, distOpencodeDir);

  for (const relReq of REQUIRED_OPENCODE_FILES) {
    if (!existsSync(join(distOpencodeDir, relReq))) {
      violations.push(`${relReq} is missing`);
    }
  }

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distOpencodeDir, file);
    for (const rule of FORBIDDEN_OPENCODE_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
  }

  // Validate package.json has zero workspace:* deps and required exports
  const pkgPath = join(distOpencodeDir, 'package.json');
  if (!existsSync(pkgPath)) {
    violations.push('package.json is missing');
  } else {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const deps = pkg?.[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, spec] of Object.entries(deps)) {
        if (typeof spec === 'string' && spec.trim().startsWith('workspace:')) {
          violations.push(`package.json: forbidden workspace dep ${field}.${name}=${spec}`);
        }
      }
    }
    for (const key of ['.', './rpc', './tui', './gui-experimental']) {
      if (!pkg?.exports?.[key]) {
        violations.push(`package.json: missing export "${key}"`);
      }
    }
  }

  // Validate gui/plugin.toml minimal capabilities & contract
  const tomlPath = join(distOpencodeDir, 'gui', 'plugin.toml');
  if (!existsSync(tomlPath)) {
    violations.push('gui/plugin.toml is missing');
  } else {
    const toml = await readFile(tomlPath, 'utf8');
    if (!/^contract\s*=\s*"1\.22"/mu.test(toml)) {
      violations.push('gui/plugin.toml: expected contract = "1.22"');
    }
    const capsMatch = /^capabilities\s*=\s*\[([^\]]*)\]/mu.exec(toml);
    if (!capsMatch) {
      violations.push('gui/plugin.toml: missing capabilities array');
    } else {
      const caps = capsMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/gu, ''))
        .filter(Boolean);
      for (const cap of caps) {
        if (!ALLOWED_GUI_CAPABILITIES.has(cap)) {
          violations.push(`gui/plugin.toml: unexpected capability "${cap}"`);
        }
      }
    }
  }

  // Verify dist/server.js never exposes any app_* admin tool definition to model catalog
  const serverPath = join(distOpencodeDir, 'dist', 'server.js');
  if (!existsSync(serverPath)) {
    violations.push('dist/server.js is missing');
  } else {
    const serverSrc = await readFile(serverPath, 'utf8');
    if (/\.add\(\{[^}]{0,120}\bname\s*:\s*["'`]app_/u.test(serverSrc)) {
      violations.push('dist/server.js: forbidden app_* tool registered via editor.add()');
    }
    if (/\bname\s*:\s*["'`]app_[a-z0-9_]+["'`]\s*,\s*description\s*:/iu.test(serverSrc)) {
      violations.push('dist/server.js: forbidden app_* tool definition exposed to model catalog');
    }
  }

  if (violations.length > 0) {
    throw new Error(`OpenCode boundary verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, scannedFiles: files.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const res = await verifyOpencodeBoundary(dir ? { distOpencodeDir: dir } : {});
  console.log(`OpenCode boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
}
