/**
 * Automated Pi Coding Agent compliance & isolation boundary scanner.
 * Ensures packaged `dist/pi/` contains:
 *   - ZERO Antigravity internal RPCs
 *   - ZERO DSH Cordis / ModuleLoader internals
 *   - ZERO OpenCode SDK internals
 *   - ZERO Codex marketplace/plugin internals
 *   - ZERO private `.pi/agent/auth.json` or `.pi/agent/settings.json` reads
 *   - ZERO machine-local absolute paths
 *   - ZERO `workspace:*` or external runtime dependencies in `package.json`
 *   - Valid `package.json` `"pi"` manifest declaring extension & skill entries
 *   - ZERO `app_*` admin tools registered in `dist/extension.js`
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.html', '.css', '.json', '.md', '.txt', '.toml', '.yml', '.yaml']);

const REQUIRED_PI_FILES = Object.freeze([
  'package.json',
  'README.md',
  'LICENSE',
  'dist/extension.js',
  'scripts/colab-drive-upload.mjs',
  'scripts/colab-create-runtime.mjs',
  'ui/index.html',
  'ui/console.js',
  'ui/console.css',
  'assets/logo.png',
  'skills/model-scheduler/SKILL.md',
]);

export const FORBIDDEN_PI_PATTERNS = Object.freeze([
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
  // Codex-only internals
  { id: 'codex-package-name', pattern: /codex-model-scheduler/u },
  { id: 'codex-backup-format', pattern: /model-scheduler-codex-backup/u },
  { id: 'codex-data-dir-env', pattern: /MODEL_SCHEDULER_CODEX_DATA_DIR/u },
  { id: 'codex-quota-slot', pattern: /\bcodexQuota\b/u },
  { id: 'codex-quota-endpoint', pattern: /\bapp_refresh_codex_quota\b/u },
  { id: 'codex-quota-fetcher', pattern: /\bfetchCodexAccountQuota\b/u },
  // Hermes-only host adapter internals
  { id: 'hermes-package-name', pattern: /hermes-model-scheduler/u },
  { id: 'hermes-backup-format', pattern: /model-scheduler-hermes-backup/u },
  { id: 'hermes-data-dir-env', pattern: /MODEL_SCHEDULER_HERMES_DATA_DIR/u },
  { id: 'cross-config-sync', pattern: /codex-config-sync|hermes-config-sync|\bapp_direct_gateway_/u },
  // Private Pi credential/settings/session scraping (POSIX & Windows)
  { id: 'pi-auth-json-scrape', pattern: /\.pi[\\/]agent[\\/]auth\.json/u },
  { id: 'pi-settings-json-scrape', pattern: /\.pi[\\/]agent[\\/]settings\.json/u },
  { id: 'pi-sessions-scrape', pattern: /\.pi[\\/]agent[\\/]sessions\b/u },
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
      violations.push(`${relative(rootDir, full)}: forbidden symlink in packaged Pi bundle`);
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

export async function verifyPiBoundary({ distPiDir = join(repoRoot, 'dist', 'pi') } = {}) {
  if (!existsSync(distPiDir)) {
    throw new Error(`Pi dist directory not found: ${distPiDir}`);
  }
  const violations = [];
  const files = await collectTextFiles(distPiDir, [], violations, distPiDir);

  for (const relReq of REQUIRED_PI_FILES) {
    if (!existsSync(join(distPiDir, relReq))) {
      violations.push(`${relReq} is missing`);
    }
  }

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distPiDir, file);
    for (const rule of FORBIDDEN_PI_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
  }

  const pkgPath = join(distPiDir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    if (pkg.name !== 'pi-model-scheduler') {
      violations.push(`package.json: expected name "pi-model-scheduler", got "${pkg.name}"`);
    }
    if (!pkg.version) {
      violations.push('package.json: missing version');
    }
    if (!Array.isArray(pkg.pi?.extensions) || !pkg.pi.extensions.includes('./dist/extension.js')) {
      violations.push('package.json: pi.extensions must include "./dist/extension.js"');
    }
    if (!Array.isArray(pkg.pi?.skills) || !pkg.pi.skills.includes('./skills/model-scheduler')) {
      violations.push('package.json: pi.skills must include "./skills/model-scheduler"');
    }
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const deps = pkg?.[field];
      if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
        violations.push(`package.json: packaged extension must have zero external ${field}`);
      }
    }
    if (JSON.stringify(pkg).includes('workspace:')) {
      violations.push('package.json: contains forbidden workspace:* protocol');
    }
  }

  const skillPath = join(distPiDir, 'skills', 'model-scheduler', 'SKILL.md');
  if (existsSync(skillPath)) {
    const skillText = await readFile(skillPath, 'utf8');
    if (!/^---\s*\n[\s\S]*?\bname:\s*model-scheduler\b[\s\S]*?\bdescription:\s*\S+/u.test(skillText)) {
      violations.push('skills/model-scheduler/SKILL.md: missing valid YAML frontmatter (name: model-scheduler, description)');
    }
  }

  // Ensure extension bundle never registers any app_* admin tool via registerTool or tool catalog object
  const extPath = join(distPiDir, 'dist', 'extension.js');
  if (existsSync(extPath)) {
    const extJs = await readFile(extPath, 'utf8');
    const directMatches = [...extJs.matchAll(/\bregisterTool\s*\(\s*\{[^;]{0,300}\b["']?name["']?\s*:\s*["'`](app_[^"'`]+)["'`]/gu)];
    if (directMatches.length > 0) {
      violations.push(`dist/extension.js: registers forbidden admin tool(s): ${directMatches.map((m) => m[1]).join(', ')}`);
    }
    if (/["']?name["']?\s*:\s*["'`](app_[a-z0-9_]+)["'`]\s*,\s*(?:["']?label["']?\s*:|["']?description["']?\s*:)/iu.test(extJs)) {
      violations.push('dist/extension.js: forbidden app_* tool definition exposed to model catalog');
    }
  }

  if (violations.length > 0) {
    throw new Error(`Pi boundary verification failed:\n${violations.map((v) => `  - ${v}`).join('\n')}`);
  }
  return { ok: true, scannedFiles: files.length, filesScanned: files.length, violations: [] };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dirArg = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, 'dist', 'pi');
  verifyPiBoundary({ distPiDir: dirArg })
    .then((res) => {
      console.log(`Pi boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
