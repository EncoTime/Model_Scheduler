/**
 * Automated Hermes Agent compliance & isolation boundary scanner.
 * Ensures packaged `dist/hermes/` complies with Hermes Plugin Catalog rules:
 *   - Exact required files present (plugin.yaml, __init__.py, _bridge.py, dist/bridge.mjs, ui/*, skills/*)
 *   - Valid `plugin.yaml` v2 declaring exact 5 tools (ZERO `app_*`) and exact 3 hooks (no duplicate keys)
 *   - Python AST check across ALL `*.py` / `*.pyw` files: ONLY stdlib + `hermes_sdk` (+ submodules) + relative imports;
 *     NO module-level `register` def/async def/assign, NO `eval`/`exec`/`compile`/`__import__`/`importlib`/`builtins.*`/
 *     `runpy`/`pydoc`/`pkgutil`/`zipimport`/`_imp` (while allowing benign `re.compile()`), exact 5 declared tools (ZERO `app_*`)
 *   - ZERO `.pyc` / `.pyo` / `__pycache__`, symlinks, `node_modules/`, `.env`, tests (`*.test.*`/`*.spec.*`/`test_*.py`/`*_test.py`),
 *     `.DS_Store`, `.git/`, or binaries (Rule 17)
 *   - ZERO self-update code or GitHub Releases API fetching across code/scripts/HTML (Rule 3)
 *   - ZERO private Hermes credential reads (`.hermes/.env`, `.hermes/auth.json`, programmatic `'.env'`/`'auth.json'`/backticks) (Rule 11)
 *   - ZERO `tool.app_*` handlers in `dist/bridge.mjs`
 *   - ZERO cross-platform AGY / DSH / OpenCode / Codex / Pi leakage
 *   - ZERO machine-local absolute paths
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.py', '.pyw', '.html', '.css', '.json', '.md', '.txt', '.toml', '.yml', '.yaml',
  '.sh', '.ps1', '.bat', '.cmd',
]);
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.py', '.pyw', '.sh', '.ps1', '.bat', '.cmd', '.html']);

const REQUIRED_HERMES_FILES = Object.freeze([
  'plugin.yaml',
  '__init__.py',
  '_bridge.py',
  'README.md',
  'LICENSE',
  'dist/bridge.mjs',
  'scripts/colab-drive-upload.mjs',
  'scripts/colab-create-runtime.mjs',
  'ui/index.html',
  'ui/console.js',
  'ui/console.css',
  'assets/logo.png',
  'skills/model-scheduler/SKILL.md',
]);

const EXPECTED_TOOLS = Object.freeze([
  'get_routing_summary',
  'open_scheduler_console',
  'poll_scheduler_run',
  'run_code_implement',
  'run_detail_plan',
]);

const EXPECTED_HOOKS = Object.freeze([
  'post_tool_call',
  'pre_llm_call',
  'pre_tool_call',
]);

const CHECKED_YAML_KEYS = new Set([
  'manifest_version',
  'name',
  'version',
  'description',
  'kind',
  'requires_hermes',
  'provides_tools',
  'provides_hooks',
  'provides_middleware',
]);

const SELF_UPDATE_FETCH_RE = /releases\/latest|releases\/download|raw\.githubusercontent\.com|codeload\.github\.com/u;
const SELF_UPDATE_WRITE_RE = /writeTextFile|renamePath|writeFile\(|writeFileSync|renameSync|copyFileSync|cpSync|createWriteStream/u;

export const FORBIDDEN_HERMES_PATTERNS = Object.freeze([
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
  { id: 'codex-config-sync', pattern: /codex-config-sync|\bsyncCodexHostConfig\b|\brestoreCodexHostConfig\b/u },
  // Pi-only internals
  { id: 'pi-package-name', pattern: /pi-model-scheduler/u },
  { id: 'pi-backup-format', pattern: /model-scheduler-pi-backup/u },
  { id: 'pi-data-dir-env', pattern: /MODEL_SCHEDULER_PI_DATA_DIR/u },
  // Hermes private credential & session DB reads (Catalog Rule 11 + plugin-guard-v18)
  { id: 'hermes-env-scrape', pattern: /\.hermes[\\/]\.env\b/u },
  { id: 'hermes-auth-json-scrape', pattern: /\.hermes[\\/]auth\.json\b/u },
  { id: 'hermes-env-literal', pattern: /["'`]\.env["'`]/u },
  { id: 'hermes-auth-json-literal', pattern: /["'`]auth\.json["'`]/u },
  { id: 'hermes-sessions-scrape', pattern: /\.hermes[\\/](?:sessions|state\.db|history\.jsonl)\b/u },
  { id: 'host-transcript-scrape', pattern: /transcript(?:_full)?\.jsonl\b/u },
  { id: 'agy-brain-dir-scrape', pattern: /\.gemini[\\/]antigravity[\\/]brain\b/u },
  { id: 'vscode-state-db-scrape', pattern: /\bstate\.vscdb\b/u },
  // Self-update prohibition (Catalog Rule 3)
  { id: 'self-update-updater-class', pattern: /\bPluginUpdater\b/u },
  { id: 'self-update-apply-fn', pattern: /\bapplyGithubUpdate\b/u },
  { id: 'self-update-updater-file', pattern: /\bupdater\.mjs\b/u },
  // Machine-local absolute path leaks
  { id: 'leak-macos-users', pattern: /\/Users\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-macos-volumes', pattern: /\/Volumes\/[A-Za-z0-9._-]+\//u },
  { id: 'leak-win-users', pattern: /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[A-Za-z0-9._-]+(?:\\\\|\\|\/)/iu },
]);

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/u.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function checkDuplicateYamlKeys(yamlText, violations) {
  const seen = new Set();
  for (const line of String(yamlText || '').split(/\r?\n/u)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):/u.exec(line);
    if (!m) continue;
    const key = m[1];
    if (CHECKED_YAML_KEYS.has(key)) {
      if (seen.has(key)) {
        violations.push(`plugin.yaml: duplicate top-level key "${key}"`);
      }
      seen.add(key);
    }
  }
}

function parseYamlListField(yamlText, fieldName) {
  const lines = String(yamlText || '').split(/\r?\n/u);
  const keyRe = new RegExp(`^${fieldName}:\\s*(.*)$`, 'u');
  for (let i = 0; i < lines.length; i++) {
    const m = keyRe.exec(lines[i]);
    if (!m) continue;
    const rest = stripYamlComment(m[1]).trim();
    if (rest.startsWith('[')) {
      let buf = rest;
      let j = i;
      while (!buf.includes(']') && j + 1 < lines.length) {
        j += 1;
        buf += ` ${stripYamlComment(lines[j]).trim()}`;
      }
      const closeIdx = buf.indexOf(']');
      const inner = closeIdx >= 0 ? buf.slice(1, closeIdx) : buf.slice(1);
      return inner
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/gu, ''))
        .filter(Boolean);
    }
    if (rest) {
      return [rest.replace(/^["']|["']$/gu, '')];
    }
    const items = [];
    for (let j = i + 1; j < lines.length; j++) {
      const raw = lines[j];
      const noComment = stripYamlComment(raw);
      const trimmed = noComment.trim();
      if (!trimmed) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*:/u.test(raw)) break;
      if (!/^[ \t]*-(?:\s|$)/u.test(noComment)) break;
      const val = trimmed
        .replace(/^-\s*/u, '')
        .trim()
        .replace(/^["']|["']$/gu, '');
      if (val) items.push(val);
    }
    return items;
  }
  return null;
}

async function collectEntries(dir, { textFiles = [], pyFiles = [], allEntries = [] } = {}) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const isSymlink = entry.isSymbolicLink();
    allEntries.push({ full, name: entry.name, isDir: entry.isDirectory(), isFile: entry.isFile(), isSymlink });
    if (isSymlink) continue;
    if (entry.isDirectory()) {
      await collectEntries(full, { textFiles, pyFiles, allEntries });
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (ext === '.py' || ext === '.pyw') pyFiles.push(full);
      if (TEXT_EXTENSIONS.has(ext)) {
        textFiles.push(full);
      }
    }
  }
  return { textFiles, pyFiles, allEntries };
}

function hasForbiddenBinaryHeader(buf) {
  if (buf.length < 4) return '';
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'ELF';
  if (buf[0] === 0x4d && buf[1] === 0x5a) return 'PE/MZ';
  if (buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return 'WASM';
  const be = buf.readUInt32BE(0);
  if (be === 0xfeedface || be === 0xfeedfacf || be === 0xcafebabe || be === 0xcefaedfe || be === 0xcffaedfe) {
    return 'Mach-O';
  }
  return '';
}

function checkPythonFilesAst(pyFiles, distHermesDir, violations) {
  if (pyFiles.length === 0) return;

  const checker = [
    'import ast, json, os, sys',
    'STDLIB = set(sys.stdlib_module_names) if hasattr(sys, "stdlib_module_names") else {',
    '  "__future__", "abc", "asyncio", "atexit", "base64", "codecs", "collections", "concurrent",',
    '  "contextlib", "copy", "dataclasses", "datetime", "enum", "errno", "fnmatch", "functools",',
    '  "glob", "hashlib", "hmac", "http", "inspect", "io", "itertools", "json", "logging", "math",',
    '  "ntpath", "os", "pathlib", "posixpath", "queue", "re", "shutil", "signal", "socket", "ssl",',
    '  "stat", "string", "subprocess", "sys", "tempfile", "textwrap", "threading", "time",',
    '  "traceback", "types", "typing", "urllib", "uuid", "warnings", "weakref",',
    '}',
    'ALLOWED_EXTRA = {"hermes_sdk"}',
    'FORBIDDEN_ROOTS = {"importlib", "builtins", "runpy", "pydoc", "pkgutil", "zipimport", "_imp"}',
    'FORBIDDEN_NAMES = {"eval", "exec", "__import__", "__builtins__"}',
    'FORBIDDEN_BARE_CALLS = {"eval", "exec", "compile", "__import__", "import_module"}',
    'issues = []',
    'tools_found = []',
    'target_files = json.loads(os.environ["MS_HERMES_PY_FILES"]) if "MS_HERMES_PY_FILES" in os.environ else sys.argv[1:]',
    'for path in target_files:',
    '  with open(path, "r", encoding="utf-8") as f:',
    '    src = f.read()',
    '  try:',
    '    tree = ast.parse(src, filename=path)',
    '    compile(tree, path, "exec")',
    '  except SyntaxError as exc:',
    '    issues.append(f"{path}: SyntaxError: {exc}")',
    '    continue',
    '  for stmt in tree.body:',
    '    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)) and stmt.name == "register":',
    '      issues.append(f"{path}: legacy register(ctx) function is forbidden")',
    '    elif isinstance(stmt, ast.Assign):',
    '      for t in stmt.targets:',
    '        if isinstance(t, ast.Name) and t.id == "register":',
    '          issues.append(f"{path}: legacy register(ctx) assignment is forbidden")',
    '    elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id == "register":',
    '      issues.append(f"{path}: legacy register(ctx) assignment is forbidden")',
    '  plugin_aliases = {"plugin"}',
    '  for stmt in tree.body:',
    '    if isinstance(stmt, ast.Assign) and isinstance(stmt.value, ast.Name) and stmt.value.id in plugin_aliases:',
    '      for t in stmt.targets:',
    '        if isinstance(t, ast.Name): plugin_aliases.add(t.id)',
    '  for node in ast.walk(tree):',
    '    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in FORBIDDEN_NAMES:',
    '      issues.append(f"{path}: forbidden reference to {node.id}")',
    '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):',
    '      for dec in node.decorator_list:',
    '        target = dec.func if isinstance(dec, ast.Call) else dec',
    '        if isinstance(target, ast.Attribute) and target.attr == "tool":',
    '          tname = node.name',
    '          if isinstance(dec, ast.Call):',
    '            for kw in dec.keywords:',
    '              if kw.arg == "name":',
    '                if isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):',
    '                  tname = kw.value.value',
    '                else:',
    '                  issues.append(f"{path}: non-constant tool name= kwarg is forbidden")',
    '                  tname = "<dynamic>"',
    '          tools_found.append(tname)',
    '    if isinstance(node, ast.Call):',
    '      if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_BARE_CALLS:',
    '        issues.append(f"{path}: forbidden call to {node.func.id}()")',
    '      elif isinstance(node.func, ast.Attribute):',
    '        if node.func.attr in ("eval", "exec", "__import__", "import_module"):',
    '          issues.append(f"{path}: forbidden attribute call .{node.func.attr}()")',
    '        elif node.func.attr == "compile" and isinstance(node.func.value, ast.Name) and node.func.value.id == "builtins":',
    '          issues.append(f"{path}: forbidden attribute call builtins.compile()")',
    '        elif isinstance(node.func.value, ast.Name) and node.func.value.id in plugin_aliases and node.func.attr == "tool":',
    '          if node.args:',
    '            explicit = None',
    '            for kw in node.keywords:',
    '              if kw.arg == "name":',
    '                if isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):',
    '                  explicit = kw.value.value',
    '                else:',
    '                  issues.append(f"{path}: non-constant plugin.tool(name=...) is forbidden")',
    '                  explicit = "<dynamic>"',
    '            if explicit is not None:',
    '              tools_found.append(explicit)',
    '            elif isinstance(node.args[0], ast.Name):',
    '              tools_found.append(node.args[0].id)',
    '            else:',
    '              issues.append(f"{path}: unresolvable imperative plugin.tool(...) call")',
    '      elif isinstance(node.func, ast.Call) and isinstance(node.func.func, ast.Attribute):',
    '        if isinstance(node.func.func.value, ast.Name) and node.func.func.value.id in plugin_aliases and node.func.func.attr == "tool":',
    '          explicit = None',
    '          for kw in node.func.keywords:',
    '            if kw.arg == "name":',
    '              if isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):',
    '                explicit = kw.value.value',
    '              else:',
    '                issues.append(f"{path}: non-constant plugin.tool(name=...)(fn) is forbidden")',
    '                explicit = "<dynamic>"',
    '          if explicit is not None:',
    '            tools_found.append(explicit)',
    '          elif node.args and isinstance(node.args[0], ast.Name):',
    '            tools_found.append(node.args[0].id)',
    '          else:',
    '            issues.append(f"{path}: unresolvable plugin.tool(...)(...) call")',
    '    if isinstance(node, ast.Import):',
    '      for alias in node.names:',
    '        root = alias.name.split(".", 1)[0]',
    '        if root in FORBIDDEN_ROOTS:',
    '          issues.append(f"{path}: forbidden dynamic import module {alias.name}")',
    '        elif root not in STDLIB and root not in ALLOWED_EXTRA:',
    '          issues.append(f"{path}: disallowed import {alias.name}")',
    '    elif isinstance(node, ast.ImportFrom):',
    '      if node.level == 0 and node.module:',
    '        root = node.module.split(".", 1)[0]',
    '        if root in FORBIDDEN_ROOTS:',
    '          issues.append(f"{path}: forbidden dynamic from-import {node.module}")',
    '        elif root not in STDLIB and root not in ALLOWED_EXTRA:',
    '          issues.append(f"{path}: disallowed from-import {node.module}")',
    'print(json.dumps({"issues": issues, "tools": sorted(tools_found)}))',
  ].join('\n');

  const pyCandidates = [
    ['python3', []],
    ['python', []],
    ...(process.platform === 'win32' ? [['py', ['-3']]] : []),
  ];
  let chosen = null;
  for (const [bin, prefix] of pyCandidates) {
    try {
      const ver = execFileSync(bin, [...prefix, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (/Python\s+3\./iu.test(ver)) {
        chosen = { bin, prefix, shell: false };
        break;
      }
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EINVAL') {
        try {
          const ver = execFileSync(bin, [...prefix, '--version'], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: true,
          });
          if (/Python\s+3\./iu.test(ver)) {
            chosen = { bin, prefix, shell: true };
            break;
          }
        } catch {
          // try next candidate
        }
      }
    }
  }
  if (!chosen) {
    violations.push('python3/python unavailable to validate Hermes Python SDK files');
    return;
  }

  const out = execFileSync(chosen.bin, [...chosen.prefix, '-B', '-'], {
    input: checker,
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      MS_HERMES_PY_FILES: JSON.stringify(pyFiles),
    },
    ...(chosen.shell ? { shell: true } : {}),
  });
  const parsed = JSON.parse(out.trim() || '{"issues":[],"tools":[]}');
  const normDistPrefix = `${distHermesDir.replace(/\\/gu, '/').replace(/\/+$/u, '')}/`;
  for (const issue of parsed.issues || []) {
    violations.push(issue.replace(/\\/gu, '/').replace(normDistPrefix, ''));
  }
  const foundTools = Array.isArray(parsed.tools) ? parsed.tools : [];
  if (foundTools.some((t) => t.startsWith('app_'))) {
    violations.push(`Python tool registration exposes forbidden app_* tool: ${foundTools.filter((t) => t.startsWith('app_')).join(', ')}`);
  }
  if (JSON.stringify([...foundTools].sort()) !== JSON.stringify([...EXPECTED_TOOLS].sort())) {
    violations.push(`Python @plugin.tool registration mismatch (got ${JSON.stringify(foundTools)})`);
  }
}

export async function verifyHermesBoundary({ distHermesDir = join(repoRoot, 'dist', 'hermes') } = {}) {
  if (!existsSync(distHermesDir)) {
    throw new Error(`Hermes dist directory not found: ${distHermesDir}`);
  }
  const { textFiles, pyFiles, allEntries } = await collectEntries(distHermesDir);
  const violations = [];

  for (const relReq of REQUIRED_HERMES_FILES) {
    if (!existsSync(join(distHermesDir, relReq))) {
      violations.push(`${relReq} is missing`);
    }
  }

  // Rule 17: no bytecode, symlinks, node_modules, .env, tests, .DS_Store, .git, or native binaries
  for (const entry of allEntries) {
    const rel = relative(distHermesDir, entry.full);
    if (entry.isSymlink) {
      violations.push(`${rel}: forbidden symlink in packaged Hermes bundle`);
      continue;
    }
    if (entry.name === '__pycache__' || /\.(?:pyc|pyo)$/iu.test(entry.name)) {
      violations.push(`${rel}: forbidden Python bytecode artifact`);
    } else if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.DS_Store') {
      violations.push(`${rel}: forbidden packaged artifact`);
    } else if (entry.name === '.env' || entry.name.startsWith('.env.')) {
      violations.push(`${rel}: forbidden .env file`);
    } else if (
      /\.(?:test|spec)\.(?:m?js|cjs|ts|pyw?)$/iu.test(entry.name) ||
      /(?:^test_.*|_test)\.pyw?$/iu.test(entry.name)
    ) {
      violations.push(`${rel}: forbidden test file in packaged bundle`);
    } else if (entry.isFile && !TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      const buf = await readFile(entry.full);
      const binType = hasForbiddenBinaryHeader(buf);
      if (binType) {
        violations.push(`${rel}: forbidden ${binType} binary executable`);
      }
    }
  }

  for (const file of textFiles) {
    const content = await readFile(file, 'utf8');
    const rel = relative(distHermesDir, file);
    for (const rule of FORBIDDEN_HERMES_PATTERNS) {
      const m = rule.pattern.exec(content);
      if (m) {
        violations.push(`${rel}: matched forbidden rule "${rule.id}" (${m[0]})`);
      }
    }
    const ext = extname(file).toLowerCase();
    if (CODE_EXTENSIONS.has(ext)) {
      const fetchMatch = SELF_UPDATE_FETCH_RE.exec(content);
      if (fetchMatch) {
        violations.push(`${rel}: matched Catalog Rule 3 self-update fetch URL (${fetchMatch[0]})`);
      }
      if (fetchMatch && SELF_UPDATE_WRITE_RE.test(content)) {
        violations.push(`${rel}: matched Catalog CI dual fetch+write self-updater gate`);
      }
    }
  }

  const bridgePath = join(distHermesDir, 'dist', 'bridge.mjs');
  if (existsSync(bridgePath)) {
    const bridgeSrc = await readFile(bridgePath, 'utf8');
    if (/["'`]tool\.app_[a-z0-9_]+["'`]/iu.test(bridgeSrc)) {
      violations.push('dist/bridge.mjs: forbidden tool.app_* handler exposed');
    }
  }

  const yamlPath = join(distHermesDir, 'plugin.yaml');
  if (existsSync(yamlPath)) {
    const yaml = await readFile(yamlPath, 'utf8');
    checkDuplicateYamlKeys(yaml, violations);
    if (!/^manifest_version:\s*2\s*$/mu.test(yaml)) {
      violations.push('plugin.yaml: expected manifest_version: 2');
    }
    if (!/^name:\s*["']?model-scheduler["']?\s*$/mu.test(yaml)) {
      violations.push('plugin.yaml: expected name: model-scheduler');
    }
    if (!/^version:\s*["']?\d+\.\d+\.\d+[^"'\r\n]*["']?\s*$/mu.test(yaml)) {
      violations.push('plugin.yaml: missing valid SemVer version');
    }
    if (!/^description:\s*\S+/mu.test(yaml)) {
      violations.push('plugin.yaml: missing description');
    }
    if (!/^kind:\s*["']?standalone["']?\s*$/mu.test(yaml)) {
      violations.push('plugin.yaml: expected kind: standalone');
    }
    if (!/^requires_hermes:\s*["']?>=\d+\.\d+\.\d+["']?\s*$/mu.test(yaml)) {
      violations.push('plugin.yaml: missing valid requires_hermes SemVer floor');
    }
    if (yaml.includes('workspace:')) {
      violations.push('plugin.yaml: contains forbidden workspace:* protocol');
    }
    const tools = parseYamlListField(yaml, 'provides_tools') || [];
    if (JSON.stringify([...tools].sort()) !== JSON.stringify([...EXPECTED_TOOLS].sort())) {
      violations.push(`plugin.yaml: provides_tools mismatch (got ${JSON.stringify(tools)})`);
    }
    if (tools.some((t) => t.startsWith('app_'))) {
      violations.push('plugin.yaml: forbidden app_* admin tool declared');
    }
    const hooks = parseYamlListField(yaml, 'provides_hooks') || [];
    if (JSON.stringify([...hooks].sort()) !== JSON.stringify([...EXPECTED_HOOKS].sort())) {
      violations.push(`plugin.yaml: provides_hooks mismatch (got ${JSON.stringify(hooks)})`);
    }
    const mw = parseYamlListField(yaml, 'provides_middleware') || [];
    if (mw.length > 0) {
      violations.push(`plugin.yaml: unexpected provides_middleware entries (${JSON.stringify(mw)})`);
    }
  }

  const initPath = join(distHermesDir, '__init__.py');
  if (existsSync(initPath)) {
    const initPy = await readFile(initPath, 'utf8');
    if (!/^plugin\s*=\s*Plugin\(\)/mu.test(initPy)) {
      violations.push('__init__.py: missing module-level plugin = Plugin()');
    }
  }

  const skillPath = join(distHermesDir, 'skills', 'model-scheduler', 'SKILL.md');
  if (existsSync(skillPath)) {
    const skillText = await readFile(skillPath, 'utf8');
    if (!/^---\s*\n[\s\S]*?\bname:\s*model-scheduler\b[\s\S]*?\bdescription:\s*\S+/u.test(skillText)) {
      violations.push('skills/model-scheduler/SKILL.md: missing valid YAML frontmatter (name: model-scheduler, description)');
    }
  }

  checkPythonFilesAst(pyFiles, distHermesDir, violations);

  if (violations.length > 0) {
    throw new Error(`Hermes boundary verification failed:\n${violations.map((v) => `  - ${v}`).join('\n')}`);
  }
  return { ok: true, scannedFiles: textFiles.length, filesScanned: textFiles.length, violations: [] };
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  const dirArg = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, 'dist', 'hermes');
  verifyHermesBoundary({ distHermesDir: dirArg })
    .then((res) => {
      console.log(`Hermes boundary OK (${res.scannedFiles} files scanned, 0 violations)`);
    })
    .catch((err) => {
      console.error(err?.message || String(err));
      process.exitCode = 1;
    });
}
