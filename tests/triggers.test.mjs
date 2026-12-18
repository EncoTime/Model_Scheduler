import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SchedulerStore } from '../src/server/store.mjs';
import {
  DEFAULT_TRIGGER_ID,
  DEFAULT_TRIGGER_PHRASE,
  rewriteSkillFrontmatter,
  syncSkillTriggers,
  validateTriggerPhrase,
} from '../src/server/triggers.mjs';

test('triggers validate multilingual phrases, reject duplicates/secrets, and protect built-in default', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-triggers-store-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    assert.equal(store.config.triggers.length, 1);
    assert.equal(store.config.triggers[0].phrase, DEFAULT_TRIGGER_PHRASE);
    assert.equal(store.config.triggers[0].builtin, true);

    // Multilingual phrases
    await store.addTrigger('三模型');
    await store.addTrigger('マルチモデル');
    await store.addTrigger('트리모델');
    await store.addTrigger('три модели');
    assert.equal(store.config.triggers.length, 5);

    // Case-insensitive duplicate rejected
    await assert.rejects(() => store.addTrigger('model scheduler'), /已存在/);
    await assert.rejects(() => store.addTrigger('三模型'), /已存在/);

    // Invalid phrases rejected
    assert.throws(() => validateTriggerPhrase(''), /不能为空/);
    assert.throws(() => validateTriggerPhrase('line1\nline2'), /控制字符/);
    assert.throws(() => validateTriggerPhrase('sk-1234567890abcdef'), /密钥/);

    // Built-in default cannot be deleted
    await assert.rejects(() => store.deleteTrigger(DEFAULT_TRIGGER_ID), /不可删除/);

    // Toggle and delete custom phrase
    const custom = store.config.triggers.find((t) => t.phrase === '三模型');
    await store.toggleTrigger(custom.id, false);
    assert.equal(store.config.triggers.find((t) => t.id === custom.id).enabled, false);
    await store.deleteTrigger(custom.id);
    assert.equal(store.config.triggers.some((t) => t.phrase === '三模型'), false);

    // Backup round-trip & strict validation
    const backup = store.exportSafeConfig('0.1.0');
    assert.equal(backup.config.triggers.length, 4);
    const badBackup = structuredClone(backup);
    badBackup.config.triggers.push({ phrase: 'sk-1234567890abcdef', enabled: true });
    await assert.rejects(() => store.importSafeConfig(badBackup, { currentPluginVersion: '0.1.0' }), /配置参数错误/);
    const imported = await store.importSafeConfig(backup, { currentPluginVersion: '0.1.0' });
    assert.equal(imported.triggers.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncSkillTriggers safely rewrites SKILL.md frontmatter for multilingual triggers and preserves body', async () => {
  const pluginRoot = await mkdtemp(join(tmpdir(), 'ms-triggers-skill-'));
  try {
    const skillDir = join(pluginRoot, 'skills', 'tri-model-workflow');
    await mkdir(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    const originalBody = '\n# Workflow Body\n\nKeep me intact.\n';
    await writeFile(
      skillPath,
      `---\nname: tri-model-workflow\ndescription: "old"\n---${originalBody}`,
      'utf8',
    );

    const triggers = [
      { id: DEFAULT_TRIGGER_ID, phrase: 'Model Scheduler', enabled: true, builtin: true },
      { id: 'trg-1', phrase: '三模型: 启动', enabled: true, builtin: false },
      { id: 'trg-2', phrase: 'disabled-phrase', enabled: false, builtin: false },
      { id: 'trg-3', phrase: 'マルチモデル', enabled: true, builtin: false },
    ];

    const res = await syncSkillTriggers(pluginRoot, triggers);
    assert.equal(res.synced, true);
    assert.equal(res.changed, true);
    assert.deepEqual(res.activePhrases, ['Model Scheduler', '三模型: 启动', 'マルチモデル']);

    const after = await readFile(skillPath, 'utf8');
    assert.ok(after.includes('name: tri-model-workflow'));
    assert.ok(after.includes('Model Scheduler'));
    assert.ok(after.includes('三模型: 启动'));
    assert.ok(after.includes('マルチモデル'));
    assert.ok(!after.includes('disabled-phrase'));
    assert.ok(after.endsWith(originalBody));

    // Re-running with same triggers is idempotent (changed: false)
    const second = await syncSkillTriggers(pluginRoot, triggers);
    assert.equal(second.changed, false);

    // Fallback to default if all triggers are disabled
    const fallbackMd = rewriteSkillFrontmatter(after, [
      { id: DEFAULT_TRIGGER_ID, phrase: 'Model Scheduler', enabled: false, builtin: true },
    ]);
    assert.ok(fallbackMd.includes('Model Scheduler'));
  } finally {
    await rm(pluginRoot, { recursive: true, force: true });
  }
});
