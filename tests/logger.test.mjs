import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { isValidLogDir, PluginLogger } from '../src/server/logger.mjs';
import { SchedulerStore } from '../src/server/store.mjs';

test('PluginLogger filters by level, redacts secrets, rotates/prunes files older than retentionHours, and supports category filtering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-logger-test-'));
  const secretKey = 'sk-super-secret-value-99887766';
  try {
    const logger = new PluginLogger({
      defaultDir: dir,
      config: { enabled: true, level: 'warn', retentionHours: 72, dir: '' },
      getSecrets: () => [secretKey],
    });
    await logger.init();

    // Info should be dropped when level=warn
    logger.info('plugin', 'boot', 'This info should be skipped');
    logger.warn('model', 'run.attempt.failed', `Upstream rejected key ${secretKey}`, {
      providerId: 'packycode',
      raw: `Bearer ${secretKey}`,
    });
    logger.error('plugin', 'server.error', 'Fatal plugin debug error', { code: 500 });
    await logger.flush();

    const all = await logger.readRecent({ level: 'all', category: 'all' });
    assert.equal(all.entries.length, 2);
    assert.equal(all.fileCount, 1);
    assert.equal(all.entries[0].level, 'error');
    assert.equal(all.entries[1].level, 'warn');
    assert.equal(all.entries[1].category, 'model');

    // Verify raw file on disk has zero plaintext secrets
    const rawContent = JSON.stringify(all.entries);
    assert.ok(!rawContent.includes(secretKey));

    // Category & level filters
    const modelOnly = await logger.readRecent({ category: 'model' });
    assert.equal(modelOnly.entries.length, 1);
    assert.equal(modelOnly.entries[0].event, 'run.attempt.failed');

    const errorOnly = await logger.readRecent({ level: 'error' });
    assert.equal(errorOnly.entries.length, 1);
    assert.equal(errorOnly.entries[0].category, 'plugin');

    // Rotation pruning: create an old 80h-old log file and an untouched 10h-old log file
    const oldFile = join(dir, 'model-scheduler-2020-01-01.jsonl');
    const recentFile = join(dir, 'model-scheduler-2026-12-16.jsonl');
    const now = Date.now();
    await writeFile(oldFile, '{"ts":"2020-01-01T00:00:00Z","level":"info","category":"plugin","event":"old","msg":"old"}\n', 'utf8');
    await writeFile(recentFile, '{"ts":"2026-12-16T00:00:00Z","level":"info","category":"plugin","event":"recent","msg":"recent"}\n', 'utf8');
    await utimes(oldFile, new Date(now - 80 * 3600 * 1000), new Date(now - 80 * 3600 * 1000));
    await utimes(recentFile, new Date(now - 10 * 3600 * 1000), new Date(now - 10 * 3600 * 1000));

    const pruned = await logger.rotateAndPrune(now);
    assert.equal(pruned, 1);
    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(recentFile), true);

    // Clear logs
    const cleared = await logger.clearLogs();
    assert.ok(cleared.deletedCount >= 2);
    const afterClear = await logger.getStats();
    assert.equal(afterClear.fileCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('isValidLogDir and SchedulerStore.updateLogging validate paths, levels, retentionHours, and backup round-trip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-store-log-'));
  try {
    assert.equal(isValidLogDir(''), true);
    assert.equal(isValidLogDir('relative/path'), false);
    assert.equal(isValidLogDir('/tmp/sk-1234567890abcdef'), false);

    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.logging.enabled, true);
    assert.equal(store.config.logging.level, 'info');
    assert.equal(store.config.logging.retentionHours, 72);
    assert.equal(store.config.logging.dir, '');

    const saved = await store.updateLogging({ level: 'warn', retentionHours: 48, dir: join(dir, 'custom-logs') });
    assert.equal(saved.level, 'warn');
    assert.equal(saved.retentionHours, 48);

    await assert.rejects(() => store.updateLogging({ dir: 'not-absolute/logs' }), /绝对路径/);

    // Backup export & strict validation
    const backup = store.exportSafeConfig('0.1.0');
    assert.equal(backup.config.logging.retentionHours, 48);

    const badBackup = structuredClone(backup);
    badBackup.config.logging.level = 'verbose';
    await assert.rejects(() => store.importSafeConfig(badBackup, { currentPluginVersion: '0.1.0' }), /配置参数错误/);

    const badRetention = structuredClone(backup);
    badRetention.config.logging.retentionHours = 9999;
    await assert.rejects(() => store.importSafeConfig(badRetention, { currentPluginVersion: '0.1.0' }), /配置参数错误/);

    const okImport = await store.importSafeConfig(backup, { currentPluginVersion: '0.1.0' });
    assert.equal(okImport.logging.level, 'warn');
    assert.equal(okImport.logging.retentionHours, 48);

    // Ensure persisted config file contains logging section
    const diskConfig = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.equal(diskConfig.logging.retentionHours, 48);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('clearLogs only deletes managed log names and leaves unrelated personal logs untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-logger-managed-'));
  try {
    const logger = new PluginLogger({ defaultDir: dir });
    const managedActive = join(dir, 'model-scheduler-2026-12-22.jsonl');
    const managedRotatedDot = join(dir, 'model-scheduler-2026-12-22.1.jsonl');
    const managedRotatedTime = join(dir, 'model-scheduler-2026-12-22-012345-678-1.jsonl');
    const personalLog = join(dir, 'model-scheduler-personal.jsonl');
    const notesLog = join(dir, 'model-scheduler-notes.jsonl');
    await writeFile(managedActive, '{}\n', 'utf8');
    await writeFile(managedRotatedDot, '{}\n', 'utf8');
    await writeFile(managedRotatedTime, '{}\n', 'utf8');
    await writeFile(personalLog, '{"personal":true}\n', 'utf8');
    await writeFile(notesLog, '{"notes":true}\n', 'utf8');

    const cleared = await logger.clearLogs();
    assert.equal(cleared.deletedCount, 3);
    assert.equal(existsSync(managedActive), false);
    assert.equal(existsSync(managedRotatedDot), false);
    assert.equal(existsSync(managedRotatedTime), false);
    assert.equal(existsSync(personalLog), true);
    assert.equal(existsSync(notesLog), true);
    assert.equal(await readFile(personalLog, 'utf8'), '{"personal":true}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Round 3 logger fixes: Windows ADS/trailing-dot/device names, /var/db & /libexec, symlink escape, and non-object JSONL filtering', async () => {
  assert.equal(isValidLogDir('C:\\Windows.\\logs', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('C:\\Temp\\logs:ads', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('C:\\Temp\\CON\\logs', { platform: 'win32', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('/var/db/ms-logs', { platform: 'darwin', allowAnyOs: true }), false);
  assert.equal(isValidLogDir('/libexec/ms-logs', { platform: 'linux', allowAnyOs: true }), false);

  const dir = await mkdtemp(join(tmpdir(), 'ms-logger-r3-'));
  try {
    if (process.platform !== 'win32') {
      const sym = join(dir, 'etc-link');
      await symlink('/etc', sym);
      assert.equal(isValidLogDir(join(sym, 'ms-logs')), false);
    }
    const logFile = join(dir, 'model-scheduler-2026-01-01.jsonl');
    await writeFile(
      logFile,
      '123\n[1,2,3]\n"str"\n{"ts":"2026-01-01T00:00:00Z","level":"info","category":"plugin","msg":"valid"}\n',
      'utf8',
    );
    const logger = new PluginLogger({ defaultDir: dir, config: { enabled: true, dir, retentionHours: 24 } });
    const recent = await logger.readRecent({ limit: 20 });
    assert.equal(recent.entries.length, 1);
    assert.equal(recent.entries[0].msg, 'valid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
