/**
 * Automated DeepSeek Harness compliance & isolation boundary scanner.
 * Ensures the packaged `dist/dsh/` bundle contains:
 *   - ZERO Antigravity internal RPCs or AGY-only concepts
 *   - ZERO OpenCode / Codex adapter internals
 *   - ZERO `workspace:*` dependencies
 *   - ZERO machine-local absolute paths
 *   - Required DSH runtime artifacts (`package.json`, `cordis.patch.yml`, `lib/index.js`, `lib/client.js`)
 *   - ZERO `app_*` admin tools registered via `tools.register(...)`
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.txt', '.yml', '.yaml']);

export const FORBIDDEN_DSH_PATTERNS = Object.freeze([
  // AGY internal RPCs & AGY-only artifacts
  { id: 'agy-internal-jetbox', pattern: /\bJetboxWriteState\b/u },
  { id: 'agy-internal-refresh-mcp', pattern: /\bRefreshMcpServers\b/u },
  { id: 'agy-internal-delete-plugin', pattern: /\bDeletePlugin\b/u },
  { id: 'agy-internal-install-custom', pattern: /\bInstallCustomization\b/u },
  { id: 'agy-orchestrator-yield', pattern: /\borchestratorYield\b/u },
  { id: 'agy-release-zip', pattern: /model-scheduler-plugin\.zip/u },
  // OpenCode-only adapter internals
  { id: 'opencode-package-name', pattern: /opencode-model-scheduler/u },
  { id: 'opencode-backup-format', pattern: /model-scheduler-opencode-backup/u },
  { id: 'opencode-plugin-sdk', pattern: /@opencode\/plugin/u },
  { id: 'opencode-data-dir-env', pattern: /MODEL_SCHEDULER_OPENCODE_DATA_DIR/u },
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
  // Host transcript / private session database scraping bans
  { id: 'host-transcript-scrape', pattern: /transcript(?:_full)?\.jsonl\b/u },
  { id: 'agy-brain-dir-scrape', pattern: /\.gemini[\\/]antigravity[\\/]brain\b/u },
  { id: 'vscode-state-db-scrape', pattern: /\bstate\.vscdb\b/u },
  { id: 'dsh-private-session-scrape', pattern: /\.dsh[\\/](?:sessions|conversations|history\.jsonl|db\.sqlite)/u },
  // Machine-local absolute path leaks (open-source redaction)
  { id: 'leak-macos-users', pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-macos-volumes', pattern: /\/Volumes\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-win-users', pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[A-Za-z0-9._-]+(?:\\\\|\\|\/)/iu },
]);

const REQUIRED_DSH_FILES = Object.freeze([
  'package.json',
  'cordis.patch.yml',
  'lib/index.js',
  'lib/client.js',
  'lib/scripts/colab-drive-upload.mjs',
  'lib/scripts/colab-create-runtime.mjs',
  'README.md',
]);

async function collectTextFiles(dir, out = [], violations = [], rootDir = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      violations.push(`${relative(rootDir, full)}: forbidden symlink in packaged DSH bundle`);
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

export async function verifyDshBoundary({
  distDshDir = join(repoRoot, 'dist', 'dsh'),
} = {}) {
  if (!existsSync(distDshDir)) {
    throw new Error(`DSH dist directory not found: ${distDshDir}`);
  }
  const violations = [];
  const files = await collectTextFiles(distDshDir, [], violations, distDshDir);

  for (const relReq of REQUIRED_DSH_FILES) {
    if (!existsSync(join(distDshDir, relReq))) {
      violations.push(`${relReq} is missing`);
    }
  }

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distDshDir, file);
    for (const rule of FORBIDDEN_DSH_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
  }

  const pkgPath = join(distDshDir, 'package.json');
  if (existsSync(pkgPath)) {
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
  }

  const indexPath = join(distDshDir, 'lib', 'index.js');
  if (existsSync(indexPath)) {
    const indexSrc = await readFile(indexPath, 'utf8');
    if (/tools\.register\(\s*\{[^}]{0,120}\bname\s*:\s*["'`]app_/u.test(indexSrc)) {
      violations.push('lib/index.js: forbidden app_* tool registered via tools.register()');
    }
    if (/\bname\s*:\s*["'`]app_[a-z0-9_]+["'`]\s*,\s*description\s*:/iu.test(indexSrc)) {
      violations.push('lib/index.js: forbidden app_* tool definition exposed to model catalog');
    }
  }

  if (violations.length > 0) {
    throw new Error(`DSH boundary verification failed:\n  - ${violations.join('\n  - ')}`);
  }
  return { ok: true, scannedFiles: files.length };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dir = process.argv[2] ? resolve(process.argv[2]) : undefined;
  const res = await verifyDshBoundary(dir ? { distDshDir: dir } : {});
  console.log(`DSH boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
}
