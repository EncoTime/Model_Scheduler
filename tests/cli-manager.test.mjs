import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CLI_SPECS,
  cleanupHomebrewAppBinLink,
  ensureHomebrewAppBinLink,
  findNpmCliJs,
  locateCliBinary,
  planCliInstall,
  planCliUninstall,
  resolveNpmRunner,
} from '../src/server/cli-manager.mjs';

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
    await writeFile(shimNpm, '#!/bin/sh\n', 'utf8');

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
    await writeFile(fakeCodex, '#!/usr/bin/env node\n', 'utf8');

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

    // macOS + Homebrew: claude previously installed via npm triggers migrateFromNpm -> brew install --cask
    const claudeMigrate = planCliInstall('claude', {
      located: { source: 'npm', displayPath: '/opt/homebrew/bin/claude' },
      env: { PATH: `${brewBin}:${nodeBin}` },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(claudeMigrate.mode, 'brew');
    assert.equal(claudeMigrate.action, 'install');
    assert.equal(claudeMigrate.packageName, 'claude-code');
    assert.equal(claudeMigrate.migrateFromNpm?.packageName, '@anthropic-ai/claude-code');

    // macOS + Homebrew: dsh installs via deepseek-harness cask (and uses --force if manual .app exists)
    const dshPlan = planCliInstall('dsh', {
      located: { source: 'native', displayPath: '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' },
      env: { PATH: brewBin },
      home: root,
      platform: 'darwin',
      execPath: fakeNode,
      brewExecutable: fakeBrew,
    });
    assert.equal(dshPlan.mode, 'brew');
    assert.equal(dshPlan.action, 'install');
    assert.equal(dshPlan.brewType, 'cask');
    assert.equal(dshPlan.packageName, 'deepseek-harness');
    assert.equal(dshPlan.force, true);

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
