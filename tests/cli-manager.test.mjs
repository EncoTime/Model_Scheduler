import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import {
  checkDshNodeVersionWarning,
  CLI_SPECS,
  CliManager,
  cleanupHomebrewAppBinLink,
  detectNpmMajorVersion,
  ensureHomebrewAppBinLink,
  fetchAgyOfficialReleaseVersion,
  findNpmCliJs,
  isExecutableInPath,
  isNativePostinstallStub,
  locateCliBinary,
  planCliInstall,
  planCliUninstall,
  resolveNpmExecution,
  resolveNpmRunner,
  validateConfiguredCliPath,
} from '#core/cli-manager.mjs';

let _canCreateFileSymlink = null;
async function canCreateFileSymlink() {
  if (_canCreateFileSymlink !== null) return _canCreateFileSymlink;
  if (process.platform !== 'win32') {
    _canCreateFileSymlink = true;
    return true;
  }
  const probeDir = await mkdtemp(join(tmpdir(), 'ms-symlink-probe-'));
  try {
    const target = join(probeDir, 'target.txt');
    const link = join(probeDir, 'link.txt');
    await writeFile(target, 'ok', 'utf8');
    await symlink(target, link);
    _canCreateFileSymlink = true;
  } catch (err) {
    _canCreateFileSymlink = !(err && (err.code === 'EPERM' || err.code === 'EACCES'));
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
  return _canCreateFileSymlink;
}

test('macOS: findNpmCliJs resolves Homebrew Cellar libexec npm-cli.js layout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-npm-macos-'));
  try {
    const cellarBin = join(root, 'Cellar', 'node', '26.15.0', 'bin');
    const libexecNpmBin = join(root, 'Cellar', 'node', '26.15.0', 'libexec', 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(cellarBin, { recursive: true });
    await mkdir(libexecNpmBin, { recursive: true });

    const fakeNode = join(cellarBin, 'node');
    const fakeNpmCli = join(libexecNpmBin, 'npm-cli.js');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(fakeNpmCli, '// fake npm-cli.js\n', 'utf8');

    const found = findNpmCliJs({ PATH: '' }, { execPath: fakeNode, home: root, platform: 'darwin' });
    assert.equal(found, fakeNpmCli);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Windows: findNpmCliJs resolves nodeDir & APPDATA layouts and resolveNpmRunner falls back to npm.cmd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-npm-win32-'));
  try {
    // Case 1: Standard Windows nodejs layout (<nodeDir>/node_modules/npm/bin/npm-cli.js)
    const nodeDir = join(root, 'nodejs');
    const bundledNpmBin = join(nodeDir, 'node_modules', 'npm', 'bin');
    await mkdir(bundledNpmBin, { recursive: true });
    const fakeNode = join(nodeDir, 'node.exe');
    const bundledNpmCli = join(bundledNpmBin, 'npm-cli.js');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(bundledNpmCli, '// win bundled npm-cli.js\n', 'utf8');

    assert.equal(
      findNpmCliJs({ Path: '' }, { execPath: fakeNode, home: root, platform: 'win32' }),
      bundledNpmCli,
    );

    // Case 2: Global APPDATA\npm layout when nodeDir has no bundled npm-cli.js
    const isolatedNodeDir = join(root, 'isolated-node');
    const appDataDir = join(root, 'AppData', 'Roaming');
    const appDataNpmBin = join(appDataDir, 'npm', 'node_modules', 'npm', 'bin');
    await mkdir(isolatedNodeDir, { recursive: true });
    await mkdir(appDataNpmBin, { recursive: true });
    const isolatedNode = join(isolatedNodeDir, 'node.exe');
    const appDataNpmCli = join(appDataNpmBin, 'npm-cli.js');
    await writeFile(isolatedNode, '', 'utf8');
    await writeFile(appDataNpmCli, '// win appdata npm-cli.js\n', 'utf8');

    assert.equal(
      findNpmCliJs({ Path: '', APPDATA: appDataDir }, { execPath: isolatedNode, home: root, platform: 'win32' }),
      appDataNpmCli,
    );

    // Case 3: Shim-only Windows layout (e.g. Volta / Scoop npm.cmd without npm-cli.js)
    const shimDir = join(root, 'volta-bin');
    await mkdir(shimDir, { recursive: true });
    const fakeNpmCmd = join(shimDir, 'npm.cmd');
    await writeFile(fakeNpmCmd, '@echo off\r\n', 'utf8');

    const runner = resolveNpmRunner(
      { Path: shimDir, APPDATA: join(root, 'empty-appdata') },
      { execPath: isolatedNode, home: root, platform: 'win32' },
    );
    assert.deepEqual(runner, { executable: fakeNpmCmd, viaNode: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Linux: findNpmCliJs resolves Debian/Ubuntu share/nodejs, symlinks, and shim fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-npm-linux-'));
  try {
    // Case 1: Debian / Ubuntu apt layout (/usr/bin/node -> /usr/share/nodejs/npm/bin/npm-cli.js)
    const usrBin = join(root, 'usr', 'bin');
    const shareNpmBin = join(root, 'usr', 'share', 'nodejs', 'npm', 'bin');
    await mkdir(usrBin, { recursive: true });
    await mkdir(shareNpmBin, { recursive: true });
    const fakeNode = join(usrBin, 'node');
    const debNpmCli = join(shareNpmBin, 'npm-cli.js');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(debNpmCli, '// debian npm-cli.js\n', 'utf8');

    assert.equal(
      findNpmCliJs({ PATH: '' }, { execPath: fakeNode, home: root, platform: 'linux' }),
      debNpmCli,
    );

    // Case 2: Symlinked npm -> .../npm-cli.js in PATH (NixOS / custom prefix)
    // Always runs on macOS/Linux; skipped on Windows only when OS lacks file symlink privilege.
    const isolatedNodeDir = join(root, 'isolated', 'bin');
    const customBinDir = join(root, 'prefix', 'bin');
    const realNpmDir = join(root, 'store', 'npm', 'bin');
    await mkdir(isolatedNodeDir, { recursive: true });
    await mkdir(customBinDir, { recursive: true });
    await mkdir(realNpmDir, { recursive: true });
    const isolatedNode = join(isolatedNodeDir, 'node');
    const realNpmCli = join(realNpmDir, 'npm-cli.js');
    await writeFile(isolatedNode, '', 'utf8');
    await writeFile(realNpmCli, '// symlinked npm-cli.js\n', 'utf8');
    if (await canCreateFileSymlink()) {
      await symlink(realNpmCli, join(customBinDir, 'npm'));

      const foundSym = findNpmCliJs({ PATH: customBinDir }, { execPath: isolatedNode, home: root, platform: 'linux' });
      assert.ok(foundSym && foundSym.endsWith(join('store', 'npm', 'bin', 'npm-cli.js')), `unexpected path: ${foundSym}`);
    }

    // Case 3: Native shim binary (Volta / mise / asdf) when npm-cli.js is absent
    const shimDir = join(root, 'mise-shims');
    await mkdir(shimDir, { recursive: true });
    const shimNpm = join(shimDir, 'npm');
    await writeFile(shimNpm, '#!/bin/sh\n', { encoding: 'utf8', mode: 0o755 });

    const runner = resolveNpmRunner({ PATH: shimDir }, { execPath: isolatedNode, home: root, platform: 'linux' });
    assert.deepEqual(runner, { executable: shimNpm, viaNode: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('locateCliBinary searches dirname(execPath) on POSIX and skips directories with same name', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-locate-'));
  try {
    const decoyDir = join(root, 'decoy');
    const nvmBin = join(root, 'nvm', 'v22', 'bin');
    await mkdir(join(decoyDir, 'codex'), { recursive: true }); // directory named "codex" must be ignored
    await mkdir(nvmBin, { recursive: true });

    const fakeNode = join(nvmBin, 'node');
    const fakeCodex = join(nvmBin, 'codex');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(fakeCodex, '#!/usr/bin/env node\n', { encoding: 'utf8', mode: 0o755 });

    const hit = locateCliBinary('codex', {
      env: { PATH: decoyDir },
      home: root,
      platform: 'linux',
      execPath: fakeNode,
    });
    assert.ok(hit);
    assert.equal(hit.displayPath, fakeCodex);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('planCliInstall prefers Homebrew for all 5 CLIs on macOS when brew exists, and falls back on Windows/Linux/no-brew', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-install-plan-'));
  try {
    const brewBin = join(root, 'homebrew', 'bin');
    const caskroomCodex = join(root, 'homebrew', 'Caskroom', 'codex');
    const cellarOpencode = join(root, 'homebrew', 'Cellar', 'opencode');
    const localBin = join(root, '.local', 'bin');
    const nodeBin = join(root, 'node', 'bin');
    const npmCliBin = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(brewBin, { recursive: true });
    await mkdir(caskroomCodex, { recursive: true });
    await mkdir(cellarOpencode, { recursive: true });
    await mkdir(localBin, { recursive: true });
    await mkdir(nodeBin, { recursive: true });
    await mkdir(npmCliBin, { recursive: true });

    const fakeBrew = join(brewBin, 'brew');
    const fakeNode = join(nodeBin, 'node');
    const fakeNpmCli = join(npmCliBin, 'npm-cli.js');
    const legacyAgy = join(localBin, 'agy');
    await writeFile(fakeBrew, '#!/bin/sh\n', 'utf8');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(fakeNpmCli, '// npm\n', 'utf8');
    await writeFile(legacyAgy, '', 'utf8');

    // macOS + Homebrew: agy installs via cask and queues cleanup of legacy ~/.local/bin/agy
    const agyPlan = planCliInstall('agy', {
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(agyPlan.mode, 'brew');
    assert.equal(agyPlan.action, 'install');
    assert.equal(agyPlan.brewType, 'cask');
    assert.equal(agyPlan.packageName, 'antigravity-cli');
    assert.deepEqual(agyPlan.cleanupAgyScriptFiles, [legacyAgy]);

    // macOS + Homebrew: already-installed Cask & Formula switch to `upgrade`
    const codexUpgrade = planCliInstall('codex', {
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(codexUpgrade.mode, 'brew');
    assert.equal(codexUpgrade.action, 'upgrade');
    assert.equal(codexUpgrade.brewType, 'cask');
    assert.equal(codexUpgrade.packageName, 'codex');

    const opencodeUpgrade = planCliInstall('opencode', {
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(opencodeUpgrade.mode, 'brew');
    assert.equal(opencodeUpgrade.action, 'upgrade');
    assert.equal(opencodeUpgrade.brewType, 'formula');
    assert.equal(opencodeUpgrade.packageName, 'opencode');

    // macOS + Homebrew: claude previously installed via npm upgrades in-place via npm (preserves original package manager)
    const claudeNpmUpgrade = planCliInstall('claude', {
      located: { source: 'npm', displayPath: '/opt/homebrew/bin/claude' },
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(claudeNpmUpgrade.mode, 'npm');

    // macOS + Homebrew: uninstalled claude uses Homebrew when preferHomebrew=true, or npm when preferHomebrew=false
    const claudeFreshBrew = planCliInstall('claude', {
      located: null,
      preferHomebrew: true,
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(claudeFreshBrew.mode, 'brew');
    assert.equal(claudeFreshBrew.action, 'install');
    assert.equal(claudeFreshBrew.packageName, 'claude-code');

    const claudeFreshNpm = planCliInstall('claude', {
      located: null,
      preferHomebrew: false,
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(claudeFreshNpm.mode, 'npm');

    // macOS + Homebrew: dsh native app is already installed -> preserve native source (no brew --force takeover)
    const dshPlan = planCliInstall('dsh', {
      located: { source: 'native', displayPath: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' },
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(dshPlan.mode, 'manual');
    assert.notEqual(dshPlan.force, true);
    assert.match(dshPlan.reason, /native/iu);
    assert.match(dshPlan.reason, /DeepSeek Harness\.app/u);

    // Existing custom npm-capable path must not fall through to global npm install
    const customCodexPlan = planCliInstall('codex', {
      located: { source: 'custom', displayPath: '/custom/bin/codex' },
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(customCodexPlan.mode, 'manual');
    assert.match(customCodexPlan.reason, /custom/iu);
    assert.match(customCodexPlan.reason, /\/custom\/bin\/codex/u);

    // macOS without Homebrew -> falls back to npm / official-script / manual
    const noBrewCodex = planCliInstall('codex', {
      env: { PATH: nodeBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: null,
    });
    assert.equal(noBrewCodex.mode, 'npm');

    const noBrewAgy = planCliInstall('agy', {
      env: { PATH: nodeBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: null,
    });
    assert.equal(noBrewAgy.mode, 'official-script');

    // Linux & Windows ignore Homebrew and use npm / official-script
    const linuxOpencode = planCliInstall('opencode', {
      env: { PATH: nodeBin },
      home: root,
      platform: 'linux',
      execPath: fakeNode,
    });
    assert.equal(linuxOpencode.mode, 'npm');

    const winAgy = planCliInstall('agy', {
      env: {},
      home: root,
      platform: 'win32',
      execPath: fakeNode,
    });
    assert.equal(winAgy.mode, 'official-script');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('planCliUninstall handles npm CLIs, Homebrew Cask & Formula, official agy script (+ .old backups), and rejects unsafe paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-uninstall-'));
  try {
    // 1. npm-managed CLI (codex installed via npm even on macOS -> uses npm uninstall)
    const nodeDir = join(root, 'node', 'bin');
    const npmBin = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(nodeDir, { recursive: true });
    await mkdir(npmBin, { recursive: true });
    const fakeNode = join(nodeDir, 'node');
    const fakeNpmCli = join(npmBin, 'npm-cli.js');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(fakeNpmCli, '// npm\n', 'utf8');

    const npmPlan = planCliUninstall('codex', null, {
      env: { PATH: nodeDir },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: null,
    });
    assert.equal(npmPlan.mode, 'npm');
    assert.equal(npmPlan.packageName, '@openai/codex');
    assert.equal(npmPlan.runner.executable, fakeNpmCli);

    // 2. macOS / Linux official agy script (~/.local/bin/agy + agy.<digits>.old backup; never deletes sibling tools)
    const localBin = join(root, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const agyBin = join(localBin, 'agy');
    const agyOld = join(localBin, 'agy.1797526704155434000.old');
    const otherTool = join(localBin, 'other-tool');
    await writeFile(agyBin, '', 'utf8');
    await writeFile(agyOld, '', 'utf8');
    await writeFile(otherTool, '', 'utf8');

    const agyPosixPlan = planCliUninstall(
      'agy',
      { displayPath: agyBin, executable: agyBin },
      { env: {}, home: root, platform: 'darwin', brewExecutable: null },
    );
    assert.equal(agyPosixPlan.mode, 'remove-files');
    assert.deepEqual(new Set(agyPosixPlan.files), new Set([agyBin, agyOld]));
    assert.ok(!agyPosixPlan.files.includes(otherTool));

    // 3. Windows official agy script (%LOCALAPPDATA%\agy\bin\agy.exe)
    const winLocalAppData = join(root, 'AppData', 'Local');
    const winAgyDir = join(winLocalAppData, 'agy', 'bin');
    await mkdir(winAgyDir, { recursive: true });
    const winAgyExe = join(winAgyDir, 'agy.exe');
    const winAgyOld = join(winAgyDir, 'agy.exe.9999.old');
    await writeFile(winAgyExe, '', 'utf8');
    await writeFile(winAgyOld, '', 'utf8');

    const agyWinPlan = planCliUninstall(
      'agy',
      { displayPath: winAgyExe, executable: winAgyExe },
      { env: { LOCALAPPDATA: winLocalAppData }, home: root, platform: 'win32' },
    );
    assert.equal(agyWinPlan.mode, 'remove-files');
    assert.deepEqual(new Set(agyWinPlan.files), new Set([winAgyExe, winAgyOld]));

    // 4. macOS Homebrew Cask (agy, dsh) & Formula (opencode)
    const brewRoot = join(root, 'homebrew');
    const brewBinDir = join(brewRoot, 'bin');
    const caskAgyDir = join(brewRoot, 'Caskroom', 'antigravity-cli', '1.5.32');
    const caskDshDir = join(brewRoot, 'Caskroom', 'deepseek-harness', '0.3.0-rc.3');
    const cellarOpencodeBin = join(brewRoot, 'Cellar', 'opencode', '2.5.1', 'bin');
    await mkdir(brewBinDir, { recursive: true });
    await mkdir(caskAgyDir, { recursive: true });
    await mkdir(caskDshDir, { recursive: true });
    await mkdir(cellarOpencodeBin, { recursive: true });

    const caskAgy = join(caskAgyDir, 'agy');
    const brewAgyLink = join(brewBinDir, 'agy');
    const cellarOpencode = join(cellarOpencodeBin, 'opencode');
    const brewOpencodeLink = join(brewBinDir, 'opencode');
    const fakeBrew = join(brewBinDir, 'brew');
    await writeFile(caskAgy, '', 'utf8');
    await writeFile(cellarOpencode, '', 'utf8');
    await writeFile(fakeBrew, '#!/bin/sh\n', 'utf8');
    if (await canCreateFileSymlink()) {
      await symlink(caskAgy, brewAgyLink);
      await symlink(cellarOpencode, brewOpencodeLink);

      const agyBrewPlan = planCliUninstall(
        'agy',
        { displayPath: brewAgyLink, executable: brewAgyLink },
        { env: { PATH: brewBinDir }, home: root, platform: 'darwin', brewExecutable: fakeBrew },
      );
      assert.equal(agyBrewPlan.mode, 'brew');
      assert.equal(agyBrewPlan.brewType, 'cask');
      assert.equal(agyBrewPlan.packageName, 'antigravity-cli');
      assert.equal(agyBrewPlan.brewExecutable, fakeBrew);

      const opencodeBrewPlan = planCliUninstall(
        'opencode',
        { displayPath: brewOpencodeLink, executable: brewOpencodeLink },
        { env: { PATH: brewBinDir }, home: root, platform: 'darwin', brewExecutable: fakeBrew },
      );
      assert.equal(opencodeBrewPlan.mode, 'brew');
      assert.equal(opencodeBrewPlan.brewType, 'formula');
      assert.equal(opencodeBrewPlan.packageName, 'opencode');
    }

    const dshAppBin = join(root, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin');
    await mkdir(dshAppBin, { recursive: true });
    const fakeDsh = join(dshAppBin, 'dsh');
    await writeFile(fakeDsh, '', 'utf8');
    const dshBrewPlan = planCliUninstall(
      'dsh',
      { displayPath: fakeDsh, executable: fakeDsh },
      { env: { PATH: brewBinDir }, home: root, platform: 'darwin', brewExecutable: fakeBrew },
    );
    assert.equal(dshBrewPlan.mode, 'brew');
    assert.equal(dshBrewPlan.brewType, 'cask');
    assert.equal(dshBrewPlan.packageName, 'deepseek-harness');

    // 5. Non-standard agy path & manual dsh on Linux -> refuse auto-delete
    const customDir = join(root, 'custom');
    await mkdir(customDir, { recursive: true });
    const customAgy = join(customDir, 'agy');
    await writeFile(customAgy, '', 'utf8');

    const unsafePlan = planCliUninstall(
      'agy',
      { displayPath: customAgy, executable: customAgy },
      { env: {}, home: root, platform: 'linux' },
    );
    assert.equal(unsafePlan.mode, 'manual');

    const dshLinuxPlan = planCliUninstall('dsh', { displayPath: '/usr/local/bin/dsh' }, { env: {}, home: root, platform: 'linux' });
    assert.equal(dshLinuxPlan.mode, 'manual');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ensureHomebrewAppBinLink & cleanupHomebrewAppBinLink manage dsh symlink safely without clobbering unrelated tools', async (t) => {
  if (!(await canCreateFileSymlink())) {
    t.skip('File symlink creation requires Developer Mode or Administrator privileges on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'ms-dsh-link-'));
  try {
    const brewBin = join(root, 'homebrew', 'bin');
    const appsDir = join(root, 'Applications');
    const dshBinDir = join(appsDir, 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin');
    await mkdir(brewBin, { recursive: true });
    await mkdir(dshBinDir, { recursive: true });

    const fakeBrew = join(brewBin, 'brew');
    const appDsh = join(dshBinDir, 'dsh');
    await writeFile(fakeBrew, '#!/bin/sh\n', 'utf8');
    await writeFile(appDsh, '#!/bin/sh\n', 'utf8');

    // 1. Creates <brewPrefix>/bin/dsh -> DeepSeek Harness.app/.../dsh when unoccupied
    const created = await ensureHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew, {
      home: root,
      appRoots: [appsDir],
    });
    assert.equal(created.linked, true);
    assert.equal(created.linkPath, join(brewBin, 'dsh'));
    assert.equal(created.target, appDsh);

    // 2. Idempotent on re-run
    const idempotent = await ensureHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew, {
      home: root,
      appRoots: [appsDir],
    });
    assert.equal(idempotent.linked, true);
    assert.equal(idempotent.unchanged, true);

    // 3. Cleanup removes only the symlink pointing into DeepSeek Harness.app
    const cleaned = await cleanupHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew);
    assert.equal(cleaned.removed, true);

    // 4. Never overwrites or removes an unrelated binary occupying <brewPrefix>/bin/dsh
    const unrelatedDsh = join(brewBin, 'dsh');
    await writeFile(unrelatedDsh, '#!/bin/sh\necho dancers-shell\n', 'utf8');
    const occupied = await ensureHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew, {
      home: root,
      appRoots: [appsDir],
    });
    assert.equal(occupied.linked, false);
    assert.equal(occupied.reason, 'occupied');

    const refusedCleanup = await cleanupHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew);
    assert.equal(refusedCleanup.removed, false);
    assert.equal(refusedCleanup.reason, 'not_symlink');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenCode & Claude CLI un-postinstalled stubs resolve to real native binaries on Windows, macOS, and Linux', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-opencode-stub-'));
  const stubText =
    'echo "Error: @opencode/cli\'s postinstall script was not run." >&2\n' +
    'echo "Run the package postinstall script or reinstall with scripts enabled." >&2\n' +
    'exit 1\n';
  const fakePe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]); // MZ PE header
  const fakeMachO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
  const fakeElf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

  try {
    // 1. Windows: npm 12 blocked postinstall -> bin/opencode.exe is 229-byte shell text stub (non-PE)
    const winPrefix = join(root, 'win-node');
    const winStubBin = join(winPrefix, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
    const winRealBin = join(
      winPrefix,
      'node_modules',
      '@opencode',
      'cli',
      'node_modules',
      '@opencode',
      'cli-windows-x64',
      'bin',
      'opencode.exe',
    );
    await mkdir(join(winPrefix, 'node_modules', '@opencode', 'cli', 'bin'), { recursive: true });
    await mkdir(
      join(winPrefix, 'node_modules', '@opencode', 'cli', 'node_modules', '@opencode', 'cli-windows-x64', 'bin'),
      { recursive: true },
    );
    await writeFile(join(winPrefix, 'opencode.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*\r\n', 'utf8');
    await writeFile(winStubBin, stubText, 'utf8');
    await writeFile(winRealBin, fakePe);

    assert.equal(isNativePostinstallStub(winStubBin, 'win32'), true);
    assert.equal(isNativePostinstallStub(winRealBin, 'win32'), false);

    const winHit = locateCliBinary('opencode', {
      env: { Path: winPrefix },
      home: root,
      platform: 'win32',
      arch: 'x64',
      execPath: join(winPrefix, 'node.exe'),
    });
    assert.equal(winHit?.displayPath, join(winPrefix, 'opencode.cmd'));
    assert.equal(winHit?.executable, winRealBin, 'Windows must skip non-PE stub and resolve to cli-windows-x64 binary');

    // When postinstall succeeded and bin/opencode.exe is a real PE binary, select it directly
    await writeFile(winStubBin, fakePe);
    const winPostHit = locateCliBinary('opencode', {
      env: { Path: winPrefix },
      home: root,
      platform: 'win32',
      arch: 'x64',
      execPath: join(winPrefix, 'node.exe'),
    });
    assert.equal(winPostHit?.executable, winStubBin);

    // 2. macOS (darwin arm64): <prefix>/bin/opencode stub unwraps to cli-darwin-arm64/bin/opencode
    const macPrefix = join(root, 'mac-prefix');
    const macBin = join(macPrefix, 'bin', 'opencode');
    const macReal = join(
      macPrefix,
      'lib',
      'node_modules',
      '@opencode',
      'cli',
      'node_modules',
      '@opencode',
      'cli-darwin-arm64',
      'bin',
      'opencode',
    );
    await mkdir(join(macPrefix, 'bin'), { recursive: true });
    await mkdir(
      join(macPrefix, 'lib', 'node_modules', '@opencode', 'cli', 'node_modules', '@opencode', 'cli-darwin-arm64', 'bin'),
      { recursive: true },
    );
    await writeFile(macBin, stubText, { encoding: 'utf8', mode: 0o755 });
    await writeFile(macReal, fakeMachO, { mode: 0o755 });

    const macHit = locateCliBinary('opencode', {
      env: { PATH: join(macPrefix, 'bin') },
      home: root,
      platform: 'darwin',
      arch: 'arm64',
      execPath: join(macPrefix, 'bin', 'node'),
    });
    assert.equal(macHit?.executable, macReal, 'macOS must unwrap postinstall stub to cli-darwin-arm64 binary');

    // Real Mach-O binary on macOS is preserved directly
    await writeFile(macBin, fakeMachO, { mode: 0o755 });
    const macNativeHit = locateCliBinary('opencode', {
      env: { PATH: join(macPrefix, 'bin') },
      home: root,
      platform: 'darwin',
      arch: 'arm64',
      execPath: join(macPrefix, 'bin', 'node'),
    });
    assert.equal(macNativeHit?.executable, macBin);

    // 3. Linux (x64): <prefix>/bin/opencode stub unwraps to hoisted cli-linux-x64/bin/opencode
    const linPrefix = join(root, 'lin-prefix');
    const linBin = join(linPrefix, 'bin', 'opencode');
    const linReal = join(linPrefix, 'lib', 'node_modules', '@opencode', 'cli-linux-x64', 'bin', 'opencode');
    await mkdir(join(linPrefix, 'bin'), { recursive: true });
    await mkdir(join(linPrefix, 'lib', 'node_modules', '@opencode', 'cli-linux-x64', 'bin'), { recursive: true });
    await writeFile(linBin, stubText, { encoding: 'utf8', mode: 0o755 });
    await writeFile(linReal, fakeElf, { mode: 0o755 });

    const linHit = locateCliBinary('opencode', {
      env: { PATH: join(linPrefix, 'bin') },
      home: root,
      platform: 'linux',
      arch: 'x64',
      execPath: join(linPrefix, 'bin', 'node'),
    });
    assert.equal(linHit?.executable, linReal, 'Linux must unwrap postinstall stub to cli-linux-x64 binary');

    // 4. Windows Claude Code CLI: non-PE bin/claude.exe stub falls back to claude-code-win32-x64/claude.exe
    const claudeStub = join(winPrefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    const claudeReal = join(
      winPrefix,
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'node_modules',
      '@anthropic-ai',
      'claude-code-win32-x64',
      'claude.exe',
    );
    await mkdir(join(winPrefix, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
    await mkdir(
      join(winPrefix, 'node_modules', '@anthropic-ai', 'claude-code', 'node_modules', '@anthropic-ai', 'claude-code-win32-x64'),
      { recursive: true },
    );
    await writeFile(join(winPrefix, 'claude.cmd'), '@ECHO off\r\n', 'utf8');
    await writeFile(claudeStub, 'echo postinstall script was not run\n', 'utf8');
    await writeFile(claudeReal, fakePe);

    const claudeHit = locateCliBinary('claude', {
      env: { Path: winPrefix },
      home: root,
      platform: 'win32',
      arch: 'x64',
      execPath: join(winPrefix, 'node.exe'),
    });
    assert.equal(claudeHit?.executable, claudeReal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('planCliInstall adds --allow-scripts for npm >= 12 on opencode/claude and omits it for npm < 12 or codex/dsh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-npm12-allow-scripts-'));
  try {
    // npm 12.0.2 layout (Linux/macOS style lib/node_modules/npm)
    const bin12 = join(root, 'node12', 'bin');
    const npm12Root = join(root, 'node12', 'lib', 'node_modules', 'npm');
    await mkdir(bin12, { recursive: true });
    await mkdir(join(npm12Root, 'bin'), { recursive: true });
    const node12 = join(bin12, 'node');
    const npm12Cli = join(npm12Root, 'bin', 'npm-cli.js');
    await writeFile(node12, '', 'utf8');
    await writeFile(npm12Cli, '// npm 12\n', 'utf8');
    await writeFile(join(npm12Root, 'package.json'), JSON.stringify({ name: 'npm', version: '12.0.2' }), 'utf8');

    assert.equal(detectNpmMajorVersion({ executable: npm12Cli, viaNode: true }), 12);

    const ocPlan12 = planCliInstall('opencode', {
      located: null,
      platform: 'linux',
      env: { PATH: '' },
      home: root,
      execPath: node12,
    });
    assert.equal(ocPlan12.mode, 'npm');
    assert.ok(ocPlan12.installArgs.includes('--allow-scripts=@opencode/cli'));

    const claudePlan12 = planCliInstall('claude', {
      located: null,
      platform: 'linux',
      env: { PATH: '' },
      home: root,
      execPath: node12,
    });
    assert.ok(claudePlan12.installArgs.includes('--allow-scripts=@anthropic-ai/claude-code'));

    const codexPlan12 = planCliInstall('codex', {
      located: null,
      platform: 'linux',
      env: { PATH: '' },
      home: root,
      execPath: node12,
    });
    assert.equal(codexPlan12.installArgs.some((a) => a.startsWith('--allow-scripts=')), false);

    // npm 10.9.0 layout (Windows style node_modules/npm)
    const dir10 = join(root, 'node10');
    const npm10Root = join(dir10, 'node_modules', 'npm');
    await mkdir(join(npm10Root, 'bin'), { recursive: true });
    const node10 = join(dir10, 'node.exe');
    const npm10Cli = join(npm10Root, 'bin', 'npm-cli.js');
    await writeFile(node10, '', 'utf8');
    await writeFile(npm10Cli, '// npm 10\n', 'utf8');
    await writeFile(join(npm10Root, 'package.json'), JSON.stringify({ name: 'npm', version: '10.9.0' }), 'utf8');

    assert.equal(detectNpmMajorVersion({ executable: npm10Cli, viaNode: true }), 10);

    const ocPlan10 = planCliInstall('opencode', {
      located: null,
      platform: 'win32',
      env: { Path: '' },
      home: root,
      execPath: node10,
    });
    assert.equal(ocPlan10.mode, 'npm');
    assert.equal(ocPlan10.installArgs.some((a) => a.startsWith('--allow-scripts=')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager.detectOne sets canAutoUninstall=false for custom non-npm paths and strips sensitive env vars', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-detect-env-'));
  const savedEnv = {
    ANTIGRAVITY_TEST_SECRET: process.env.ANTIGRAVITY_TEST_SECRET,
    CODEIUM_TEST_VAR: process.env.CODEIUM_TEST_VAR,
    CUSTOM_API_KEY: process.env.CUSTOM_API_KEY,
    SERVICE_TOKEN: process.env.SERVICE_TOKEN,
    MY_SECRET: process.env.MY_SECRET,
  };
  try {
    process.env.ANTIGRAVITY_TEST_SECRET = 'ag-val';
    process.env.CODEIUM_TEST_VAR = 'cd-val';
    process.env.CUSTOM_API_KEY = 'sk-val';
    process.env.SERVICE_TOKEN = 'tok-val';
    process.env.MY_SECRET = 'sec-val';

    const envDumpPath = join(root, 'env.json');
    const isWin = process.platform === 'win32';
    const fakeScript = join(root, isWin ? 'fake-agy.cmd' : 'fake-agy');
    const nodeScript = join(root, 'probe.cjs');
    await writeFile(
      nodeScript,
      `require('node:fs').writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify(Object.keys(process.env))); console.log('1.2.3');\n`,
      'utf8',
    );
    if (isWin) {
      await writeFile(fakeScript, `@echo off\r\n"${process.execPath}" "${nodeScript}"\r\n`, 'utf8');
    } else {
      await writeFile(
        fakeScript,
        `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify(Object.keys(process.env))); console.log('1.2.3');\n`,
        { encoding: 'utf8', mode: 0o755 },
      );
    }

    const fakeStore = {
      config: {
        cliPaths: { agy: fakeScript },
        preferHomebrew: false,
      },
    };
    const mgr = new CliManager(fakeStore);
    const state = await mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });

    assert.equal(state.installed, true);
    assert.equal(state.version, '1.2.3');
    assert.equal(state.canAutoUninstall, false);

    const seenKeys = new Set(JSON.parse(await readFile(envDumpPath, 'utf8')));
    assert.equal(seenKeys.has('ANTIGRAVITY_TEST_SECRET'), false);
    assert.equal(seenKeys.has('CODEIUM_TEST_VAR'), false);
    assert.equal(seenKeys.has('CUSTOM_API_KEY'), false);
    assert.equal(seenKeys.has('SERVICE_TOKEN'), false);
    assert.equal(seenKeys.has('MY_SECRET'), false);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('checkDshNodeVersionWarning and planCliInstall warn on unsupported Node versions for npm only', async () => {
  assert.equal(
    checkDshNodeVersionWarning('20.19.0'),
    'Note: @deepseek-ai/dsh requires Node.js >= 22.19.0 (or >= 24.0.0); current runtime is v20.19.0.',
  );
  assert.equal(
    checkDshNodeVersionWarning('22.18.0'),
    'Note: @deepseek-ai/dsh requires Node.js >= 22.19.0 (or >= 24.0.0); current runtime is v22.18.0.',
  );
  assert.equal(checkDshNodeVersionWarning('22.19.0'), null);
  assert.equal(checkDshNodeVersionWarning('24.0.0'), null);

  const root = await mkdtemp(join(tmpdir(), 'ms-dsh-node-warning-'));
  try {
    const nodeBin = join(root, 'node', 'bin');
    const npmBin = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin');
    const brewBin = join(root, 'homebrew', 'bin');
    await mkdir(nodeBin, { recursive: true });
    await mkdir(npmBin, { recursive: true });
    await mkdir(brewBin, { recursive: true });
    const fakeNode = join(nodeBin, 'node');
    const fakeNpmCli = join(npmBin, 'npm-cli.js');
    const fakeBrew = join(brewBin, 'brew');
    await writeFile(fakeNode, '', 'utf8');
    await writeFile(fakeNpmCli, '// npm\n', 'utf8');
    await writeFile(fakeBrew, '#!/bin/sh\n', 'utf8');

    const npmBase = {
      located: null,
      preferHomebrew: false,
      platform: 'linux',
      env: { PATH: nodeBin },
      home: root,
      execPath: fakeNode,
    };

    const on2019 = planCliInstall('dsh', { ...npmBase, nodeVersion: '20.19.0' });
    assert.equal(on2019.mode, 'npm');
    assert.equal(
      on2019.warning,
      'Note: @deepseek-ai/dsh requires Node.js >= 22.19.0 (or >= 24.0.0); current runtime is v20.19.0.',
    );

    const on2218 = planCliInstall('dsh', { ...npmBase, nodeVersion: '22.18.0' });
    assert.equal(on2218.mode, 'npm');
    assert.match(on2218.warning, /current runtime is v22\.18\.0\./u);

    const on2219 = planCliInstall('dsh', { ...npmBase, nodeVersion: '22.19.0' });
    assert.equal(on2219.mode, 'npm');
    assert.equal(on2219.warning, undefined);

    const on2400 = planCliInstall('dsh', { ...npmBase, nodeVersion: '24.0.0' });
    assert.equal(on2400.mode, 'npm');
    assert.equal(on2400.warning, undefined);

    const brewPlan = planCliInstall('dsh', {
      located: null,
      preferHomebrew: true,
      nodeVersion: '22.18.0',
      platform: 'darwin',
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(brewPlan.mode, 'brew');
    assert.equal(brewPlan.warning, undefined);

    const codexPlan = planCliInstall('codex', { ...npmBase, nodeVersion: '20.19.0' });
    assert.equal(codexPlan.mode, 'npm');
    assert.equal(codexPlan.warning, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('validateConfiguredCliPath ignores sk- inside identifiers while rejecting real credentials', () => {
  assert.equal(validateConfiguredCliPath('/opt/task-runner-bin/codex', 'linux').ok, true);
  assert.equal(validateConfiguredCliPath('/tmp/sk-secret12345/codex', 'linux').ok, false);
});

async function writeFakeCliProbe(root, name, version, delayMs = 0) {
  const isWin = process.platform === 'win32';
  const scriptPath = join(root, isWin ? `${name}.cmd` : name);
  const jsPath = join(root, `${name}.cjs`);
  const code =
    delayMs > 0
      ? `setTimeout(() => { console.log(${JSON.stringify(version)}); }, ${delayMs});\n`
      : `console.log(${JSON.stringify(version)});\n`;
  await writeFile(jsPath, code, 'utf8');
  if (isWin) {
    await writeFile(scriptPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
  } else {
    await writeFile(scriptPath, `#!${process.execPath}\n${code}`, { encoding: 'utf8', mode: 0o755 });
  }
  return scriptPath;
}

async function withFakeNpmEnv(root, fn) {
  const realExecPath = process.execPath;
  const fakeNodeDir = join(root, 'fake-node');
  const fakeBinDir = join(fakeNodeDir, 'bin');
  const fakeNpmBinDir = join(fakeNodeDir, 'lib', 'node_modules', 'npm', 'bin');
  await mkdir(fakeBinDir, { recursive: true });
  await mkdir(fakeNpmBinDir, { recursive: true });
  const fakeNode = join(fakeBinDir, process.platform === 'win32' ? 'node.exe' : 'node');
  if (process.platform === 'win32') {
    await copyFile(realExecPath, fakeNode);
  } else {
    await symlink(realExecPath, fakeNode);
  }
  const installRecord = join(root, 'npm-install-record.txt');
  await writeFile(
    join(fakeNpmBinDir, 'npm-cli.js'),
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(installRecord)}, process.argv.slice(2).join(' ')); console.log('fake npm installed');\n`,
    'utf8',
  );
  // Expose a fake npm-managed CLI in PATH so planCliInstall resolves source 'npm'
  // instead of a custom path (which must now be preserved rather than overwritten by global npm).
  const fakeNpmBin = join(root, 'fake-prefix', 'node_modules', '.bin');
  await mkdir(fakeNpmBin, { recursive: true });
  const fakeCodexName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  await writeFile(
    join(fakeNpmBin, fakeCodexName),
    process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n',
    { encoding: 'utf8', mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  const pathSep = process.platform === 'win32' ? ';' : ':';
  process.env.PATH = `${fakeNpmBin}${pathSep}${prevPath || ''}`;
  process.execPath = fakeNode;
  try {
    return await fn({ fakeNode, installRecord });
  } finally {
    process.execPath = realExecPath;
    process.env.PATH = prevPath;
  }
}

test('CliManager stale detectOne for path A finishing after path B does not overwrite cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-detect-generation-'));
  try {
    const slowA = await writeFakeCliProbe(root, 'slow-agy', '1.0.0', 600);
    const fastB = await writeFakeCliProbe(root, 'fast-agy', '2.0.0', 0);
    const store = {
      config: {
        cliPaths: { agy: slowA },
        preferHomebrew: false,
      },
    };
    const mgr = new CliManager(store);

    const pA = mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    store.config.cliPaths.agy = fastB;
    const pB = mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });

    const resB = await pB;
    assert.equal(resB.installed, true);
    assert.equal(resB.version, '2.0.0');
    assert.equal(resB.customPath, fastB);
    const genAfterB = mgr.detectGen.get('agy');
    assert.ok(genAfterB >= 2);

    const resA = await pA;
    assert.equal(resA.installed, true);
    // Path changed mid-probe -> detectOne retries and returns the fresh path result
    assert.equal(resA.version, '2.0.0');
    assert.equal(resA.customPath, fastB);

    // Stale detection A must not overwrite cache populated by B
    const cached = mgr.cache.get('agy');
    assert.ok(cached);
    assert.equal(cached.state.customPath, fastB);
    assert.equal(cached.state.version, '2.0.0');
    assert.equal(mgr.detectGen.get('agy'), genAfterB);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager detectOne bypasses TTL cache on custom path change and invalidate(cliId) clears cache/inflight', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-detect-invalidate-'));
  try {
    const pathA = await writeFakeCliProbe(root, 'probe-a', '3.0.0', 0);
    const pathB = await writeFakeCliProbe(root, 'probe-b', '4.0.0', 0);
    const slowProbe = await writeFakeCliProbe(root, 'probe-slow', '5.0.0', 400);
    const store = {
      config: {
        cliPaths: { agy: pathA },
        preferHomebrew: false,
      },
    };
    const mgr = new CliManager(store);

    const detectedA = await mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    assert.equal(detectedA.version, '3.0.0');
    assert.equal(detectedA.customPath, pathA);
    const genAfterA = mgr.detectGen.get('agy');
    assert.ok(mgr.cache.has('agy'));

    // Change custom path; even without forceRefresh the TTL cache must be discarded before TTL check.
    store.config.cliPaths.agy = pathB;
    const detectedB = await mgr.detectOne('agy', { forceRefresh: false, checkLatest: false });
    assert.equal(detectedB.version, '4.0.0');
    assert.equal(detectedB.customPath, pathB);
    const genAfterB = mgr.detectGen.get('agy');
    assert.ok(genAfterB > genAfterA);
    assert.equal(mgr.cache.get('agy').state.customPath, pathB);

    // invalidate() bumps generation, clears cache, and clears stale inFlight entries for that CLI only.
    const unrelatedFlight = Promise.resolve({});
    mgr.inFlight.set('codex:local:0', unrelatedFlight);
    mgr.invalidate('agy');
    assert.equal(mgr.detectGen.get('agy'), genAfterB + 1);
    assert.equal(mgr.cache.has('agy'), false);
    assert.equal(mgr.inFlight.has('codex:local:0'), true);

    // In-flight detection invalidated mid-flight must not repopulate cache.
    store.config.cliPaths.agy = slowProbe;
    const pSlow = mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    const genDuring = mgr.detectGen.get('agy');
    assert.ok([...mgr.inFlight.keys()].some((k) => String(k).startsWith('agy:')));
    mgr.invalidate('agy');
    assert.equal(mgr.detectGen.get('agy'), genDuring + 1);
    assert.equal([...mgr.inFlight.keys()].some((k) => String(k).startsWith('agy:')), false);
    const stale = await pSlow;
    assert.equal(stale.version, '5.0.0');
    // Mid-probe invalidation triggers a retry with a fresh probe and fresh cache entry
    assert.equal(mgr.cache.has('agy'), true);
    assert.equal(mgr.cache.get('agy').state.version, '5.0.0');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager._executeInstallJob stays running during deferred redetection and requires detected.installed===true to succeed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-install-redetect-'));
  try {
    await withFakeNpmEnv(root, async ({ installRecord }) => {
      const store = {
        config: {
          cliPaths: { codex: '' },
          preferHomebrew: false,
        },
      };
      const mgr = new CliManager(store);

      let resolveDetect;
      let signalStarted;
      const started = new Promise((r) => {
        signalStarted = r;
      });
      mgr.detectOne = (cliId, opts) => {
        signalStarted({ cliId, opts });
        return new Promise((resolve) => {
          resolveDetect = resolve;
        });
      };

      const job = {
        state: 'running',
        action: 'install',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        errorCode: null,
        log: '',
      };
      const p = mgr._executeInstallJob('codex', CLI_SPECS.codex, job, { preferHomebrew: false });
      const call = await started;
      assert.equal(call.cliId, 'codex');
      assert.equal(call.opts.forceRefresh, true);
      assert.equal(call.opts.checkLatest, true);
      assert.equal(job.state, 'running');
      assert.equal(job.finishedAt, null);

      resolveDetect({ installed: true, version: '9.9.9' });
      await p;
      assert.equal(job.state, 'succeeded');
      assert.ok(job.finishedAt);
      assert.equal(job.errorCode, null);
      assert.match(job.log, /Re-detecting CLI/u);
      assert.match(await readFile(installRecord, 'utf8'), /@openai\/codex/u);

      // detected.installed === false must fail the job after redetection completes
      let resolveDetectFail;
      let signalFailStarted;
      const failStarted = new Promise((r) => {
        signalFailStarted = r;
      });
      mgr.detectOne = () => {
        signalFailStarted();
        return new Promise((resolve) => {
          resolveDetectFail = resolve;
        });
      };
      const jobFail = {
        state: 'running',
        action: 'install',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        errorCode: null,
        log: '',
      };
      const pFail = mgr._executeInstallJob('codex', CLI_SPECS.codex, jobFail, { preferHomebrew: false });
      await failStarted;
      assert.equal(jobFail.state, 'running');
      assert.equal(jobFail.finishedAt, null);
      resolveDetectFail({ installed: false, version: null });
      await pFail;
      assert.equal(jobFail.state, 'failed');
      assert.ok(jobFail.finishedAt);
      assert.match(jobFail.log, /re-detection|installed=false/iu);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager._executeInstallJob fails when redetection throws', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-install-redetect-throw-'));
  try {
    await withFakeNpmEnv(root, async () => {
      const store = {
        config: {
          cliPaths: { codex: '' },
          preferHomebrew: false,
        },
      };
      const mgr = new CliManager(store);
      mgr.detectOne = async () => {
        throw new Error('detector exploded');
      };
      const job = {
        state: 'running',
        action: 'install',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        errorCode: null,
        log: '',
      };
      await mgr._executeInstallJob('codex', CLI_SPECS.codex, job, { preferHomebrew: false });
      assert.equal(job.state, 'failed');
      assert.ok(job.finishedAt);
      assert.match(job.log, /detector exploded/u);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ensureHomebrewAppBinLink & cleanupHomebrewAppBinLink resolve relative symlinks and require an exact .app path segment', async (t) => {
  if (!(await canCreateFileSymlink())) {
    t.skip('File symlink creation requires Developer Mode or Administrator privileges on Windows');
    return;
  }
  const root = await mkdtemp(join(tmpdir(), 'ms-dsh-link-relative-'));
  try {
    const brewBin = join(root, 'homebrew', 'bin');
    const appsDir = join(root, 'Applications');
    const appName = 'DeepSeek Harness.app';
    const dshBinDir = join(appsDir, appName, 'Contents', 'Resources', 'runtime', 'cli', 'bin');
    await mkdir(brewBin, { recursive: true });
    await mkdir(dshBinDir, { recursive: true });
    const fakeBrew = join(brewBin, 'brew');
    const appDsh = join(dshBinDir, 'dsh');
    await writeFile(fakeBrew, '#!/bin/sh\n', 'utf8');
    await writeFile(appDsh, '#!/bin/sh\n', 'utf8');
    const linkPath = join(brewBin, 'dsh');

    // Relative symlink target pointing into the app bundle is recognized and safely cleaned up
    await symlink(relative(brewBin, appDsh), linkPath);
    const ensured = await ensureHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew, {
      home: root,
      appRoots: [appsDir],
    });
    assert.equal(ensured.linked, true);
    assert.equal(ensured.unchanged, true);
    const cleaned = await cleanupHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew);
    assert.equal(cleaned.removed, true);

    // Substring-only app segment (e.g. DeepSeek Harness.app.backup) must be refused
    const lookalikeBinDir = join(
      appsDir,
      `${appName}.backup`,
      'Contents',
      'Resources',
      'runtime',
      'cli',
      'bin',
    );
    await mkdir(lookalikeBinDir, { recursive: true });
    const lookalikeDsh = join(lookalikeBinDir, 'dsh');
    await writeFile(lookalikeDsh, '#!/bin/sh\n', 'utf8');
    await symlink(relative(brewBin, lookalikeDsh), linkPath);

    const refusedCleanup = await cleanupHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew);
    assert.equal(refusedCleanup.removed, false);
    assert.equal(refusedCleanup.reason, 'different_target');
    const refusedEnsure = await ensureHomebrewAppBinLink('dsh', CLI_SPECS.dsh, fakeBrew, {
      home: root,
      appRoots: [appsDir],
    });
    assert.equal(refusedEnsure.linked, false);
    assert.equal(refusedEnsure.reason, 'occupied');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager.detectOne bumps detectGen on forceRefresh, retries mid-probe invalidation, and preserves newer cached latestVersion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-detect-retry-v2-'));
  try {
    const fastProbe = await writeFakeCliProbe(root, 'probe-fast', '1.0.0', 0);
    const slowProbe = await writeFakeCliProbe(root, 'probe-slow', '1.0.0', 300);
    const store = {
      config: {
        cliPaths: { agy: fastProbe },
        preferHomebrew: false,
      },
    };
    const mgr = new CliManager(store);

    const first = await mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    assert.equal(first.version, '1.0.0');
    const genAfterFirst = mgr.detectGen.get('agy');

    // forceRefresh bumps detectGen before capture
    const second = await mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    assert.equal(second.version, '1.0.0');
    assert.equal(mgr.detectGen.get('agy'), genAfterFirst + 1);

    // Mid-probe invalidation retries with a fresh probe rather than caching stale state
    store.config.cliPaths.agy = slowProbe;
    const pSlow = mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    await new Promise((r) => setTimeout(r, 60));
    mgr.invalidate('agy');
    const retried = await pSlow;
    assert.equal(retried.version, '1.0.0');
    assert.equal(retried.customPath, slowProbe);
    assert.equal(mgr.cache.has('agy'), true);
    assert.equal(mgr.cache.get('agy').state.version, '1.0.0');

    // Preserve newer latestVersion/latestCheckedAtMs written to cache by a concurrent probe
    const store2 = {
      config: {
        cliPaths: { agy: slowProbe },
        preferHomebrew: false,
      },
    };
    const mgr2 = new CliManager(store2);
    await mgr2.detectOne('agy', { forceRefresh: true, checkLatest: false });
    const oldDetectedAt = Date.now() - 10 * 60_000;
    const newerCheckedAtMs = Date.now() + 60_000;
    const cachedState = {
      id: 'agy',
      name: CLI_SPECS.agy.name,
      installed: true,
      version: '1.0.0',
      latestVersion: '1.0.0',
      updateAvailable: false,
      executable: slowProbe,
      displayPath: slowProbe,
      customPath: slowProbe,
      source: 'custom',
    };
    mgr2.cache.set('agy', {
      state: cachedState,
      detectedAtMs: oldDetectedAt,
      latestCheckedAtMs: 1000,
    });

    const pPreserve = mgr2.detectOne('agy', { forceRefresh: true, checkLatest: false });
    await new Promise((r) => setTimeout(r, 60));
    mgr2.cache.set('agy', {
      state: { ...cachedState, latestVersion: '2.0.0', updateAvailable: true },
      detectedAtMs: Date.now(),
      latestCheckedAtMs: newerCheckedAtMs,
    });
    const preserved = await pPreserve;
    assert.equal(preserved.latestVersion, '2.0.0');
    assert.equal(preserved.updateAvailable, true);
    assert.equal(mgr2.cache.get('agy').state.latestVersion, '2.0.0');
    assert.equal(mgr2.cache.get('agy').latestCheckedAtMs, newerCheckedAtMs);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager.detectOne retries through multiple mid-probe generation bumps and returns the latest executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-cli-detect-multibump-'));
  try {
    const pathA = await writeFakeCliProbe(root, 'probe-multi-a', '1.0.0', 300);
    const pathB = await writeFakeCliProbe(root, 'probe-multi-b', '2.0.0', 300);
    const store = {
      config: {
        cliPaths: { agy: pathA },
        preferHomebrew: false,
      },
    };
    const mgr = new CliManager(store);

    const pending = mgr.detectOne('agy', { forceRefresh: true, checkLatest: false });
    await new Promise((r) => setTimeout(r, 70));
    mgr.invalidate('agy');
    await new Promise((r) => setTimeout(r, 320));
    store.config.cliPaths.agy = pathB;
    mgr.invalidate('agy');
    await new Promise((r) => setTimeout(r, 320));
    mgr.invalidate('agy');

    const result = await pending;
    assert.equal(result.customPath, pathB);
    assert.equal(result.version, '2.0.0');
    assert.equal(result.executable, pathB);
    assert.equal(mgr.cache.get('agy')?.state.customPath, pathB);
    assert.equal(mgr.cache.get('agy')?.state.version, '2.0.0');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI_SPECS.agy configures official release sources and fetchAgyOfficialReleaseVersion parses GitHub & falls back to releases.json', async () => {
  assert.equal(CLI_SPECS.agy.githubReleaseRepo, 'google-antigravity/antigravity-cli');
  assert.equal(CLI_SPECS.agy.releaseFeedUrl, 'https://antigravity.google/api/releases.json');

  // 1. Primary GitHub Releases latest
  const ghCalls = [];
  const verFromGh = await fetchAgyOfficialReleaseVersion({
    fetchImpl: async (url) => {
      ghCalls.push(String(url));
      return new Response(JSON.stringify({ tag_name: '1.6.2', draft: false, prerelease: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(verFromGh, '1.6.2');
  assert.equal(ghCalls.length, 1);
  assert.ok(ghCalls[0].includes('api.github.com/repos/google-antigravity/antigravity-cli/releases/latest'));

  // 2. Ignores draft/prerelease and falls back to antigravity.google/api/releases.json
  const verDraftFallback = await fetchAgyOfficialReleaseVersion({
    fetchImpl: async (url) => {
      if (String(url).includes('api.github.com')) {
        return new Response(JSON.stringify({ tag_name: '9.9.9-rc.1', draft: false, prerelease: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ latest: { cli: { version: '1.6.1' } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(verDraftFallback, '1.6.1');

  // 3. Falls back cleanly on GitHub 403 rate limit
  const verRateLimitFallback = await fetchAgyOfficialReleaseVersion({
    fetchImpl: async (url) => {
      if (String(url).includes('api.github.com')) {
        return new Response('rate limited', { status: 403 });
      }
      return new Response(JSON.stringify({ latest: { cli: { version: '1.5.30' } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal(verRateLimitFallback, '1.5.30');
});

test('resolveNpmExecution retry log uses basename without duplicating node or leaking full npm-cli.js path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ms-npm-retry-log-'));
  try {
    const binDir = join(root, 'bin');
    const npmBinDir = join(root, 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(binDir, { recursive: true });
    await mkdir(npmBinDir, { recursive: true });
    const siblingNodeName = process.platform === 'win32' ? 'node.exe' : 'node';
    const siblingNode = join(binDir, siblingNodeName);
    const npmCliJs = join(npmBinDir, 'npm-cli.js');
    await writeFile(siblingNode, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
    await writeFile(npmCliJs, '// fake npm-cli\n', 'utf8');

    const runner = { executable: npmCliJs, viaNode: true };
    const retryExec = resolveNpmExecution(runner, ['install', '-g', 'pkg', '--allow-scripts=pkg'], { PATH: '' });
    assert.equal(retryExec.executable, siblingNode);
    assert.equal(retryExec.args[0], npmCliJs);
    assert.ok(!retryExec.logCommand.includes(root), `logCommand must not leak absolute path: ${retryExec.logCommand}`);
    assert.ok(!retryExec.logCommand.includes('node "node"'), `logCommand must not duplicate node: ${retryExec.logCommand}`);
    assert.ok(retryExec.logCommand.includes('npm-cli.js'));
    assert.ok(retryExec.logCommand.includes('--allow-scripts=pkg'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveNpmExecution keeps shim dir ahead of bundled execPath and hoists siblingNode in PATH', async () => {
  const shim = resolveNpmExecution(
    { executable: '/Users/dev/.volta/bin/npm', viaNode: false },
    ['install', '-g', '@openai/codex'],
    { PATH: '/usr/bin:/bin' },
    { platform: 'darwin', execPath: '/Applications/Antigravity.app/Contents/MacOS/node' },
  );
  const shimParts = shim.env.PATH.split(':');
  assert.ok(shimParts.indexOf('/Users/dev/.volta/bin') < shimParts.indexOf('/Applications/Antigravity.app/Contents/MacOS'));

  const root = await mkdtemp(join(tmpdir(), 'ms-sib-hoist-'));
  try {
    await mkdir(join(root, 'bin'), { recursive: true });
    await mkdir(join(root, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    const sibBin = process.platform === 'win32' ? 'node.exe' : 'node';
    await writeFile(join(root, 'bin', sibBin), '#!/bin/sh\n', { mode: 0o755 });
    const npmCliJs = join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    await writeFile(npmCliJs, '', 'utf8');
    const sep = process.platform === 'win32' ? ';' : ':';
    const bundledDir = process.platform === 'win32' ? 'C:\\Bundled\\Node' : '/Applications/Antigravity.app/Contents/MacOS';
    const sib = resolveNpmExecution(
      { executable: npmCliJs, viaNode: true },
      ['install', '-g', '@opencode/cli'],
      { [process.platform === 'win32' ? 'Path' : 'PATH']: `${bundledDir}${sep}${join(root, 'bin')}` },
      { execPath: join(bundledDir, sibBin) },
    );
    const key = process.platform === 'win32' ? Object.keys(sib.env).find((k) => k.toLowerCase() === 'path') : 'PATH';
    const parts = sib.env[key].split(sep);
    assert.ok(parts.indexOf(join(root, 'bin')) < parts.indexOf(bundledDir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Round 8 cli-manager: agy uninstall rejects custom/symlink, Win ADS/trailing-dot blocked, getCachedStates honors preferHomebrew, and 429 probes do not retry', async () => {
  const work = await mkdtemp(join(tmpdir(), 'ms-cli-r8-'));
  try {
    const fakeHome = join(work, 'home');
    const customDir = join(work, 'custom-bin');
    await mkdir(join(fakeHome, '.local', 'bin'), { recursive: true });
    await mkdir(customDir, { recursive: true });
    const customBin = join(customDir, 'agy');
    await writeFile(customBin, '#!/bin/sh\necho 1.6.3\n', 'utf8');
    const symOfficial = join(fakeHome, '.local', 'bin', 'agy');
    await symlink(customBin, symOfficial);

    assert.equal(
      planCliUninstall(
        'agy',
        { executable: customBin, displayPath: customBin, source: 'custom' },
        { platform: 'linux', home: fakeHome, env: {} },
      ).mode,
      'manual',
    );
    assert.equal(
      planCliUninstall(
        'agy',
        { executable: symOfficial, displayPath: symOfficial, source: 'native' },
        { platform: 'linux', home: fakeHome, env: {} },
      ).mode,
      'manual',
    );

    assert.equal(validateConfiguredCliPath('C:\\Users\\alice\\evil.txt:hidden.js', 'win32').ok, false);
    assert.equal(validateConfiguredCliPath('C:\\Users\\alice\\opencode.exe.', 'win32').ok, false);

    const cm = new CliManager({ config: { cliPaths: {}, preferHomebrew: false }, getAllSecretValues: () => [] });
    const states = cm.getCachedStates();
    if (process.platform === 'darwin') {
      assert.ok(!states.codex.installHint.includes('brew'));
    }

    let ghCalls = 0;
    await fetchAgyOfficialReleaseVersion({
      releaseFeedUrl: '',
      fetchImpl: async () => {
        ghCalls++;
        return new Response('rate limit', { status: 429 });
      },
    });
    assert.equal(ghCalls, 1);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('isExecutableInPath, Windows/Linux PyPI tool dirs, uv trampoline detection, and pipx plans', async () => {
  assert.equal(isExecutableInPath('C:\\Users\\alice\\.local\\bin\\colab.exe', { PATH: 'C:\\Windows\\System32;C:\\Users\\alice\\.local\\bin\\' }, 'win32'), true);
  assert.equal(isExecutableInPath('C:\\Users\\alice\\.local\\bin\\colab.exe', { PATH: 'C:\\Windows\\System32' }, 'win32'), false);
  assert.equal(isExecutableInPath('/home/alice/.local/bin/colab', { PATH: '/usr/bin:/home/alice/.local/bin/' }, 'linux'), true);
  assert.equal(isExecutableInPath('/home/alice/.local/bin/colab', { PATH: '/usr/bin' }, 'linux'), false);

  const root = await mkdtemp(join(tmpdir(), 'ms-colab-win-linux-'));
  try {
    // 1. Linux: XDG_BIN_HOME + pipx venv classification + planCliInstall/Uninstall
    const xdgBin = join(root, 'xdg-bin');
    const pipxVenv = join(root, '.local', 'pipx', 'venvs', 'google-colab-cli');
    await mkdir(xdgBin, { recursive: true });
    await mkdir(pipxVenv, { recursive: true });
    await writeFile(join(xdgBin, 'colab'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(xdgBin, 'pipx'), '#!/bin/sh\n', { mode: 0o755 });

    const locatedLinux = locateCliBinary('colab', {
      env: { PATH: '/usr/bin', XDG_BIN_HOME: xdgBin },
      home: root,
      platform: 'linux',
    });
    assert.ok(locatedLinux);
    assert.equal(locatedLinux.inPath, false);

    const pipxBin = join(root, '.local', 'pipx', 'bin');
    await mkdir(pipxBin, { recursive: true });
    await writeFile(join(pipxBin, 'colab'), '#!/bin/sh\n', { mode: 0o755 });
    const locatedPipx = locateCliBinary('colab', {
      env: { PATH: '/usr/bin' },
      home: root,
      platform: 'linux',
    });
    assert.ok(locatedPipx);
    assert.equal(locatedPipx.source, 'pipx');

    const upPlan = planCliInstall('colab', {
      located: locatedPipx,
      env: { PATH: xdgBin, XDG_BIN_HOME: xdgBin },
      home: root,
      platform: 'linux',
    });
    assert.equal(upPlan.mode, 'pipx');
    assert.equal(upPlan.action, 'upgrade');

    const rmPlan = planCliUninstall('colab', locatedPipx, {
      env: { PATH: xdgBin, XDG_BIN_HOME: xdgBin },
      home: root,
      platform: 'linux',
    });
    assert.equal(rmPlan.mode, 'pipx');

    // 2. Windows: uv trampoline .exe inside ~/.local/bin with uv/data/tools/google-colab-cli present
    const winHome = join(root, 'winhome');
    const winLocalBin = join(winHome, '.local', 'bin');
    const winUvTool = join(winHome, 'AppData', 'Roaming', 'uv', 'data', 'tools', 'google-colab-cli');
    await mkdir(winLocalBin, { recursive: true });
    await mkdir(winUvTool, { recursive: true });
    await writeFile(join(winLocalBin, 'colab.exe'), 'MZstub');
    await writeFile(join(winLocalBin, 'uv.exe'), 'MZstub');
    const winLocated = locateCliBinary('colab', {
      env: { PATH: 'C:\\Windows\\System32', APPDATA: join(winHome, 'AppData', 'Roaming'), LOCALAPPDATA: join(winHome, 'AppData', 'Local') },
      home: winHome,
      platform: 'win32',
    });
    assert.ok(winLocated);
    assert.equal(winLocated.source, 'uv');
    assert.equal(winLocated.inPath, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CliManager.detectAll skips hidden non-required CLIs on background detect and uses 30s negative cache for missing CLIs', async () => {
  const store = {
    config: {
      preferHomebrew: false,
      cliPaths: {},
      colabMonitor: { enabled: false },
      providers: {
        p_oc: { id: 'p_oc', name: 'OC', enabled: true, cli: 'opencode' },
      },
      routing: {
        hiddenClis: ['pi', 'opencode'],
      },
    },
    getAllSecretValues: () => [],
  };
  const mgr = new CliManager(store);
  const calls = [];
  mgr.detectOne = async (cliId, opts) => {
    calls.push({ cliId, opts });
    return { id: cliId, name: cliId, installed: false, checkedAt: new Date().toISOString() };
  };

  // 1. Background detectAll skips hidden non-required 'pi', still probes hidden required 'opencode'
  await mgr.detectAll({ forceRefresh: false, checkLatest: false, includeHidden: false });
  const probedDefault = calls.map((c) => c.cliId);
  assert.equal(probedDefault.includes('pi'), false, 'Hidden non-required CLI pi must be skipped');
  assert.equal(probedDefault.includes('opencode'), true, 'Hidden CLI used by enabled provider must still be probed');

  // 2. Manual forceRefresh=true / includeHidden=true probes hidden 'pi'
  calls.length = 0;
  await mgr.detectAll({ forceRefresh: true, checkLatest: false, includeHidden: true });
  assert.equal(calls.some((c) => c.cliId === 'pi'), true, 'Explicit includeHidden/forceRefresh must probe pi');

  // 3. Negative cache TTL (30s) for missing/failed CLIs vs 5m positive cache
  const realMgr = new CliManager(store);
  realMgr.lastPreferHomebrew = false;
  realMgr.lastCustomPaths.set('pi', '');
  const now = Date.now();
  realMgr.cache.set('pi', {
    state: { id: 'pi', name: 'Pi CLI', installed: false, version: null, checkedAt: new Date(now - 10_000).toISOString() },
    detectedAtMs: now - 10_000, // within 30s negative cache
    latestCheckedAtMs: 0,
    latestFailedAtMs: 0,
  });
  const cachedMiss = await realMgr.detectOne('pi', { forceRefresh: false, checkLatest: false });
  assert.equal(cachedMiss.installed, false);
  assert.equal(realMgr.cache.get('pi').detectedAtMs, now - 10_000, 'Should reuse negative cache within 30s');

  // Expire negative cache (>30s, <5m) -> triggers re-probe (checkedAt changes)
  const staleTs = now - 35_000;
  realMgr.cache.set('pi', {
    state: { id: 'pi', name: 'Pi CLI', installed: false, version: null, checkedAt: new Date(staleTs).toISOString() },
    detectedAtMs: staleTs,
    latestCheckedAtMs: 0,
    latestFailedAtMs: 0,
  });
  await realMgr.detectOne('pi', { forceRefresh: false, checkLatest: false });
  assert.ok(realMgr.cache.get('pi').detectedAtMs > staleTs, 'Negative cache must expire after 30s');

  // 4. R1-P1-9: _getRequiredCliIds includes store.builtinProvider & explicit routing-slot runner even when hidden
  const slotStore = {
    builtinProvider: { id: 'agy', cli: 'agy', name: 'Antigravity' },
    config: {
      colabMonitor: { enabled: false },
      providers: {
        openai: { id: 'openai', name: 'OpenAI', kind: 'payg', cli: 'auto', wireApi: 'responses', enabled: true },
      },
      routing: {
        plan: [],
        implement: [{ id: 's1', providerId: 'openai', model: 'gpt-5', runner: 'codex', enabled: true }],
        hiddenClis: ['codex'],
      },
    },
    getAllSecretValues: () => [],
  };
  const slotMgr = new CliManager(slotStore);
  const reqSet = slotMgr._getRequiredCliIds();
  assert.equal(reqSet.has('agy'), true, 'builtinProvider.cli must be required');
  assert.equal(reqSet.has('codex'), true, 'explicit routing-slot runner codex must remain required when hidden');

  // 5. R2-P1-4: unified PackyCode provider resolves slot.tokenGroup wireApi (cc-sale -> anthropic -> claude + pi)
  const packyStore = {
    config: {
      colabMonitor: { enabled: false },
      providers: {
        packy: {
          id: 'packy',
          name: 'PackyCode',
          kind: 'payg',
          cli: 'auto',
          wireApi: 'chat',
          baseUrl: 'https://cf.api.fan',
          unifiedGroups: true,
          enabled: true,
        },
      },
      routing: {
        plan: [],
        implement: [{ id: 's_packy', providerId: 'packy', model: 'claude-sonnet-4-5', runner: 'auto', tokenGroup: 'cc-sale', enabled: true }],
        hiddenClis: ['claude', 'pi'],
      },
    },
    getAllSecretValues: () => [],
  };
  const packyReq = new CliManager(packyStore)._getRequiredCliIds();
  assert.equal(packyReq.has('claude'), true, 'PackyCode cc-sale auto slot must require claude CLI');
  assert.equal(packyReq.has('pi'), true, 'PackyCode anthropic auto slot must also require pi CLI');
});
