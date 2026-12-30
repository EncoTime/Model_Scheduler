import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveHostDataSurface as resolveAgySurface } from '../adapters/agy/src/store-profile.mjs';
import { pathsOverlap } from '../adapters/agy/src/updater.mjs';
import {
  restoreCodexHostConfig,
  syncCodexHostConfig,
} from '../adapters/codex/src/codex-config-sync.mjs';
import { resolveHostDataSurface as resolveCodexSurface } from '../adapters/codex/src/store-profile.mjs';
import { resolveHostDataSurface as resolveDshSurface } from '../adapters/dsh/src/store-profile.mjs';
import {
  restoreHermesHostConfig,
  syncHermesHostConfig,
} from '../adapters/hermes/src/hermes-config-sync.mjs';
import { extractPatchTargets } from '../adapters/hermes/src/host/bridge.mjs';
import { resolveHostDataSurface as resolveHermesSurface } from '../adapters/hermes/src/store-profile.mjs';
import { resolveHostDataSurface as resolveOpencodeSurface } from '../adapters/opencode/src/store-profile.mjs';
import { resolveHostDataSurface as resolvePiSurface } from '../adapters/pi/src/store-profile.mjs';
import { isValidLogDir } from '#core/logger.mjs';
import { findEscapingTargetFiles } from '#core/router.mjs';
import {
  getEnvCaseInsensitive,
  normalizePathForCompare,
  resolveChildSpawnSpec,
  stripWinExtendedPrefix,
} from '#core/runners/base.mjs';
import { buildColabPresetsBlock, isProseDocPath } from '#core/triggers-core.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Cross-OS (Windows / macOS / Linux) path & OS compatibility regressions', () => {
  it('base.mjs helpers handle \\\\?\\ prefixes, UNC, case-insensitive env, and Windows .cmd/.ps1 PATH injection', () => {
    assert.equal(stripWinExtendedPrefix('\\\\?\\C:\\Users\\Alice\\repo'), 'C:\\Users\\Alice\\repo');
    assert.equal(stripWinExtendedPrefix('//?/C:/Users/Alice/repo'), 'C:/Users/Alice/repo');
    assert.equal(stripWinExtendedPrefix('\\\\?\\UNC\\server\\share\\dir'), '\\\\server\\share\\dir');
    assert.equal(stripWinExtendedPrefix('/Users/alice/repo'), '/Users/alice/repo');

    assert.equal(
      normalizePathForCompare('\\\\?\\C:\\Users\\Alice\\Repo\\', 'win32'),
      normalizePathForCompare('c:/users/alice/repo', 'win32'),
    );
    assert.equal(
      normalizePathForCompare('/Users/Alice/cafe\u0301/', 'darwin'),
      normalizePathForCompare('/users/alice/caf\u00e9', 'darwin'),
    );
    assert.equal(getEnvCaseInsensitive({ path: 'C:\\Windows' }, 'PATH', 'win32'), 'C:\\Windows');
    assert.equal(getEnvCaseInsensitive({ path: '/usr/bin' }, 'PATH', 'linux'), undefined);

    const cmdSpec = resolveChildSpawnSpec(
      'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd',
      ['--version'],
      { Path: 'C:\\Windows\\System32' },
      { platform: 'win32' },
    );
    assert.equal(cmdSpec.verbatim, true);
    assert.match(cmdSpec.env.Path || cmdSpec.env.PATH || '', /AppData\\Roaming\\npm|npm/iu);

    const ps1Spec = resolveChildSpawnSpec(
      'C:\\Users\\Alice\\bin\\pi.ps1',
      ['--version'],
      { PATH: 'C:\\Windows\\System32' },
      { platform: 'win32' },
    );
    assert.match(ps1Spec.env.PATH || ps1Spec.env.Path || '', /Alice/iu);
  });

  it('triggers-core rejects NTFS Alternate Data Streams and formats Colab script paths cleanly', () => {
    assert.equal(isProseDocPath('src\\app.ts:notes.md', tmpdir()), false);
    assert.equal(isProseDocPath('src/app.ts:notes.md', tmpdir()), false);

    const block = buildColabPresetsBlock(
      {
        colabMonitor: {
          enabled: true,
          driveDirectUpload: { enabled: true },
          presets: [{ id: 'p1', name: 'P1', keywords: ['h3'], autoFallback: true, fallbackChain: [{ accelerator: 'T4' }] }],
        },
      },
      {
        createScript: 'C:\\Users\\Alice\\scripts\\colab-create-runtime.mjs',
        uploadScript: '\\\\server\\share\\scripts\\colab-drive-upload.mjs',
      },
    );
    assert.equal(block.includes('C:/Users/Alice/scripts/colab-create-runtime.mjs'), true);
    assert.equal(block.includes('C:\\\\Users\\\\Alice'), false);
    assert.equal(block.includes('\\\\server\\share\\scripts\\colab-drive-upload.mjs'), true);
  });

  it('router.mjs blocks symlink/.. lexical collapse escape, symlink cycles, and drive-relative targets without workspace', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-xos-router-'));
    try {
      const ws = join(tmp, 'ws');
      const outside = join(tmp, 'outside');
      mkdirSync(ws, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'secret.txt'), 'nope');
      symlinkSync(outside, join(ws, 'ext'), 'dir');
      symlinkSync(join(ws, 'loop'), join(ws, 'loop'), 'dir');

      const esc1 = findEscapingTargetFiles(['ext/../secret.txt'], ws);
      assert.deepEqual(esc1, ['ext/../secret.txt']);

      const esc2 = findEscapingTargetFiles(['loop/file.ts'], ws);
      assert.deepEqual(esc2, ['loop/file.ts']);

      const esc3 = findEscapingTargetFiles(['D:secret.txt'], '');
      assert.deepEqual(esc3, ['D:secret.txt']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('logger.mjs allows UNC only when allowUnc=true and accepts \\\\?\\ prefix normalization', () => {
    assert.equal(isValidLogDir('\\\\server\\share\\logs', { platform: 'win32' }), false);
    assert.equal(isValidLogDir('\\\\server\\share\\logs', { platform: 'win32', allowUnc: true }), true);
    assert.equal(isValidLogDir('\\\\?\\C:\\Users\\Alice\\logs', { platform: 'win32', allowAnyOs: true }), true);
  });

  it('Hermes extractPatchTargets strips a\\/b\\ and quotes; _bridge.py normalizes activation keys', () => {
    const targets = extractPatchTargets({
      patch: [
        '--- "a\\docs\\my notes.md"',
        '+++ "b\\docs\\my notes.md"',
        '@@ -1,1 +1,1 @@',
        '-old',
        '+new',
      ].join('\n'),
    });
    assert.deepEqual(targets, ['docs\\my notes.md']);

    const pyCode = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(join(rootDir, 'adapters', 'hermes', 'python'))})`,
      'import _bridge',
      'a = _bridge._canonical_data_dir_key("/tmp/ms-hermes-prof/")',
      'b = _bridge._canonical_data_dir_key("/tmp/ms-hermes-prof")',
      'assert a == b, f"{a!r} != {b!r}"',
      'print("OK")',
    ].join('\n');
    const out = execFileSync('python3', ['-B', '-c', pyCode], { encoding: 'utf8' });
    assert.equal(out.trim(), 'OK');
  });

  it('Hermes and Codex config sync preserve CRLF line endings on sync and restore', async () => {
    const tmpH = mkdtempSync(join(tmpdir(), 'ms-xos-hcrlf-'));
    const tmpC = mkdtempSync(join(tmpdir(), 'ms-xos-ccrlf-'));
    try {
      const hPath = join(tmpH, 'config.yaml');
      writeFileSync(hPath, 'providers:\r\n  openai:\r\n    base_url: "https://api.openai.com/v1"\r\n', 'utf8');
      await syncHermesHostConfig({
        env: { HERMES_HOME: tmpH },
        dataDir: join(tmpH, 'data'),
        v1BaseUrl: 'http://127.0.0.1:18722/v1',
        bearerToken: 'a'.repeat(64),
        models: [{ id: 'openai/gpt-5' }],
      });
      const hSynced = readFileSync(hPath, 'utf8');
      assert.equal(hSynced.includes('\r\n'), true);
      assert.equal(/(?<!\r)\n/u.test(hSynced), false, 'Hermes sync produced mixed LF/CRLF');
      await restoreHermesHostConfig({ env: { HERMES_HOME: tmpH }, dataDir: join(tmpH, 'data') });
      const hRestored = readFileSync(hPath, 'utf8');
      assert.equal(/(?<!\r)\n/u.test(hRestored), false, 'Hermes restore lost CRLF');

      const cPath = join(tmpC, 'config.toml');
      writeFileSync(cPath, 'model = "gpt-5"\r\n[features]\r\nfoo = true\r\n', 'utf8');
      await syncCodexHostConfig({
        env: { CODEX_HOME: tmpC },
        dataDir: join(tmpC, 'data'),
        v1BaseUrl: 'http://127.0.0.1:18721/v1',
        bearerToken: 'b'.repeat(64),
        models: [{ id: 'openai/gpt-5' }],
      });
      const cSynced = readFileSync(cPath, 'utf8');
      assert.equal(/(?<!\r)\n/u.test(cSynced), false, 'Codex sync produced mixed LF/CRLF');
      await restoreCodexHostConfig({ env: { CODEX_HOME: tmpC }, dataDir: join(tmpC, 'data') });
      const cRestored = readFileSync(cPath, 'utf8');
      assert.equal(/(?<!\r)\n/u.test(cRestored), false, 'Codex restore lost CRLF');
    } finally {
      rmSync(tmpH, { recursive: true, force: true });
      rmSync(tmpC, { recursive: true, force: true });
    }
  });

  it('updater pathsOverlap strips \\\\?\\ and all 6 store-profile resolvers handle lazy home', () => {
    assert.equal(
      pathsOverlap('\\\\?\\C:\\Users\\Alice\\plugin', 'c:/users/alice/plugin/sub', { platform: 'win32' }),
      true,
    );
    for (const fn of [
      resolveAgySurface,
      resolveCodexSurface,
      resolveDshSurface,
      resolveOpencodeSurface,
      resolvePiSurface,
      resolveHermesSurface,
    ]) {
      const res = fn('', { env: { MODEL_SCHEDULER_DATA_DIR: '/tmp/ms-explicit' }, home: '' });
      assert.equal(res.canonicalDataDir, '/tmp/ms-explicit');
    }
  });

  it('install.ps1, pack-all, export-dist-branches, boundary scanners, and UI tabs lock Windows fixes', () => {
    const ps1 = readFileSync(join(rootDir, 'scripts/install.ps1'), 'utf8');
    assert.match(ps1, /\$homeRoot\s*=\s*if\s*\(\$env:USERPROFILE/u);
    assert.match(ps1, /function Resolve-CliCommand/u);
    assert.match(ps1, /Get-Command -Name \$Name -CommandType Application/u);
    assert.match(ps1, /\[System\.IO\.Directory\]::CreateDirectory/u);
    assert.match(ps1, /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory/u);
    assert.doesNotMatch(ps1, /Expand-Archive/u);
    assert.match(ps1, /-BestEffort/u);

    const pack = readFileSync(join(rootDir, 'scripts/pack-all.mjs'), 'utf8');
    assert.match(pack, /npm-cli\\\.c\?m\?js/u);

    const exp = readFileSync(join(rootDir, 'scripts/export-dist-branches.mjs'), 'utf8');
    assert.match(exp, /core\.excludesFile=/u);
    assert.doesNotMatch(exp, /core\.excludesFile=\/dev\/null/u);

    for (const bFile of [
      'verify-agy-boundary.mjs',
      'verify-dsh-boundary.mjs',
      'verify-opencode-boundary.mjs',
      'verify-codex-boundary.mjs',
      'verify-pi-boundary.mjs',
      'verify-hermes-boundary.mjs',
    ]) {
      const src = readFileSync(join(rootDir, 'packages/compliance/src', bFile), 'utf8');
      const m = /leak-win-users',\s*pattern:\s*(\/[^,]+\/[a-z]*)/u.exec(src);
      assert.ok(m, `${bFile} missing leak-win-users regex`);
      const re = new RegExp(m[1].slice(1, m[1].lastIndexOf('/')), m[1].slice(m[1].lastIndexOf('/') + 1));
      assert.equal(re.test('C:\\\\Users\\\\Alice\\\\proj'), true, `${bFile} missed escaped C:\\\\Users\\\\`);
      assert.equal(re.test('C:/Users/Alice/proj'), true, `${bFile} missed forward-slash C:/Users/`);
      assert.equal(re.test('D:\\Users\\Alice\\proj'), true, `${bFile} missed D:\\Users\\`);
    }

    const colabUi = readFileSync(join(rootDir, 'packages/ui/src/tabs/colab.js'), 'utf8');
    assert.match(colabUi, /& '\$\{rawPath\.replace/u);
    assert.match(colabUi, /\.replace\(\/\\\\\/gu,\s*'\/'\)/u);

    const clisUi = readFileSync(join(rootDir, 'packages/ui/src/tabs/clis.js'), 'utf8');
    assert.match(clisUi, /replace\(\/\^"\(\.\*\)"\$\/u,\s*'\$1'\)/u);

    const runsUi = readFileSync(join(rootDir, 'packages/ui/src/tabs/runs.js'), 'utf8');
    assert.match(runsUi, /replace\(\/\^"\(\.\*\)"\$\/u,\s*'\$1'\)/u);
  });
});
