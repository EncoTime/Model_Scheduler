import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgyExtensions } from '#agy/ui/agy-extensions.js';
import { isToolResponseSuccess } from '#codex/host/hook.mjs';
import { buildSessionHookContext as buildCodexHookContext } from '#codex/triggers.mjs';
import { queryKeyBalance } from '#core/balance.mjs';
import {
  AdcDriveStatusCache,
  ensureDriveOutputFolder,
  initiateDriveResumableUpload,
} from '#core/colab-drive.mjs';
import { listColabSessions } from '#core/colab-ops.mjs';
import { formatCompletedRunResult } from '#core/host-service.mjs';
import { getPackyGroupCompliance } from '#core/packycode.mjs';
import { createDeltaRedactor } from '#core/redactor.mjs';
import { buildDshPatchYaml } from '#core/runners/dsh-runner.mjs';
import { isStrippedRunResultFailureText } from '#core/triggers-core.mjs';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('R2-P0-1: createDeltaRedactor redacts Drive upload_id= and >1024-char ya29./upload_id= across chunks', () => {
  const url =
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABPtcPoSecretUploadSession1234567890';
  const r1 = createDeltaRedactor([]);
  const out1 = r1.write(url) + r1.flush();
  assert.equal(out1.includes('ABPtcPoSecretUploadSession1234567890'), false);
  assert.match(out1, /&upload_id=\[redacted\]/u);

  const qUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=ABPtcPoQueryOnlyUploadSession123456';
  const r1b = createDeltaRedactor([]);
  const out1b = r1b.write(qUrl) + r1b.flush();
  assert.equal(out1b.includes('ABPtcPoQueryOnlyUploadSession123456'), false);
  assert.match(out1b, /\?upload_id=\[redacted\]/u);

  const longYa29 = 'prefix ya29.' + 'A'.repeat(1100) + 'TAILSECRET999 end';
  const r2 = createDeltaRedactor([]);
  const out2 = r2.write(longYa29.slice(0, 1105)) + r2.write(longYa29.slice(1105)) + r2.flush();
  assert.equal(out2.includes('TAILSECRET999'), false);
  assert.match(out2, /(?:ya29\.)?\[redacted\] end$/u);

  const longUpload = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=' + 'B'.repeat(1100) + 'UPTAIL999 done';
  const r3 = createDeltaRedactor([]);
  const out3 = r3.write(longUpload.slice(0, 1120)) + r3.write(longUpload.slice(1120)) + r3.flush();
  assert.equal(out3.includes('UPTAIL999'), false);
  assert.match(out3, /(?:upload_id=)?\[redacted\] done$/u);
});

test('R2-P0-2: PackyCode auto group with empty autoGroups fails closed (skipHttpProbe=true, zero cf.api.fan probes)', async () => {
  const prov = {
    id: 'pk',
    name: 'Packy',
    templateId: 'packycode',
    baseUrl: 'https://cf.api.fan',
    consoleUrl: 'https://www.packyapi.com',
  };
  const compUnresolved = getPackyGroupCompliance(prov, 'https://cf.api.fan', {
    tokenGroupOverride: 'auto',
    autoGroups: [],
  });
  assert.equal(compUnresolved.skipHttpProbe, true);

  const compResolved = getPackyGroupCompliance(prov, 'https://cf.api.fan', {
    tokenGroupOverride: 'auto',
    autoGroups: ['default'],
  });
  assert.equal(compResolved.skipHttpProbe, false);

  const urls = [];
  await queryKeyBalance({
    baseUrl: 'https://cf.api.fan',
    apiKey: 'sk-packy-auto-123456',
    templateId: 'packycode',
    tokenGroup: 'auto',
    autoGroups: [],
    groupSource: 'api',
    consoleUrl: 'https://www.packyapi.com',
    fetchImpl: async (u) => {
      urls.push(String(u));
      return { ok: false, status: 502, async text() { return 'Bad Gateway'; } };
    },
  });
  assert.equal(urls.filter((u) => u.includes('cf.api.fan')).length, 0);
});

test('R2-P0-3: AGY createAgyExtensions triggers.renderModeCardExtra scopes domId cleanly without ReferenceError', () => {
  const ext = createAgyExtensions({
    byId: () => null,
    domId: (id) => `ms-${id}`,
    idAttrs: (id) => `id="ms-${id}"`,
    uiState: { data: { config: { yieldToOrchestrator: true } }, triggerMutating: false },
    tr: (k) => k,
    esc: (s) => String(s),
    renderInfoTip: () => '<span>tip</span>',
  });
  const html = ext.triggers.renderModeCardExtra({}, 'keywords');
  assert.match(html, /for="ms-toggle-yield-orchestrator"/u);
  assert.match(html, /aria-describedby="ms-hint-yield-orchestrator"/u);
});

test('R2-P0-4: install.sh sync_with_backup catches first-directory failure, rolls back, and exits non-zero', () => {
  const out = execFileSync(
    'bash',
    [
      '-c',
      `
      set -euo pipefail
      TMP_DIR="$(mktemp -d)"
      trap 'chmod -R u+w "$TMP_DIR" 2>/dev/null || true; rm -rf "$TMP_DIR"' EXIT
      eval "$(awk '/^sync_stage_to_target\\(\\)/,/^if \\[\\[ "\\$PLATFORM"/' ${JSON.stringify(join(repoRoot, 'scripts', 'install.sh'))} | sed '$d')"
      STAGE="$TMP_DIR/stage"; TARGET="$TMP_DIR/target"
      mkdir -p "$STAGE/a" "$STAGE/z" "$TARGET/a" "$TARGET/z"
      printf "NEW_V2" > "$STAGE/a/newfile.txt"
      printf "NEW_V2" > "$STAGE/z/newfile.txt"
      printf "OLD_STALE" > "$TARGET/stale.txt"
      FIRST_DIR="$(find "$STAGE" -mindepth 1 -maxdepth 1 -type d | head -n 1 | xargs basename)"
      chmod 555 "$TARGET/$FIRST_DIR"
      set +e
      sync_with_backup "$STAGE" "$TARGET" >/dev/null 2>&1
      rc=$?
      set -e
      locked_copied="$(test -e "$TARGET/$FIRST_DIR/newfile.txt" && echo YES || echo NO)"
      stale_exists="$(test -e "$TARGET/stale.txt" && echo YES || echo NO)"
      echo "rc=$rc locked_copied=$locked_copied stale_exists=$stale_exists"
      `,
    ],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(out, 'rc=1 locked_copied=NO stale_exists=YES');
});

test('R2-P0-5: Codex buildSessionHookContext never emits unclosed or orphan XML delimiters under tight budgets', () => {
  const scripts = {
    driveUploadScript: '/x/marketplaces/model-scheduler-marketplace/plugins/model-scheduler/scripts/colab-drive-upload.mjs',
    createRuntimeScript: '/x/marketplaces/model-scheduler-marketplace/plugins/model-scheduler/scripts/colab-create-runtime.mjs',
  };
  for (let len = 30; len <= 60; len += 2) {
    const out = buildCodexHookContext(
      {
        triggerMode: 'keywords',
        triggers: [
          { id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true },
          ...Array.from({ length: 16 }, (_, i) => ({
            id: `t${i}`,
            phrase: `tr-${i}-${'x'.repeat(len)}`.slice(0, 60),
            enabled: true,
            builtin: false,
          })),
        ],
        routing: { stagePrompts: { overall: { enabled: true, text: 'Verify contracts before Stage 2. '.repeat(20) } } },
        colabMonitor: {
          enabled: true,
          driveDirectUpload: { enabled: true, folderId: '1234567890abcdef' },
          presets: Array.from({ length: 4 }, (_, i) => ({
            id: `p-${i}`,
            name: `P${i}`,
            enabled: true,
            keywords: [`run train-${i}`],
            accelerator: 'A100',
            autoFallback: true,
            fallbackChain: [{ accelerator: 'L4' }],
            lifecycle: 'persistent',
            outputMode: 'drive_resumable',
            taskPrompt: 'Train. '.repeat(12),
          })),
        },
      },
      scripts,
    );
    assert.ok(out.length <= 2850, `len=${len} exceeded 2850: ${out.length}`);
    for (const tag of ['colab_presets', 'stage1_req']) {
      const opens = (out.match(new RegExp(`<${tag}_[a-f0-9]+>\\n`, 'g')) || []).length;
      const closes = (out.match(new RegExp(`<\\/${tag}_[a-f0-9]+>`, 'g')) || []).length;
      assert.equal(opens, closes, `len=${len} mismatched <${tag}_*> opens=${opens} closes=${closes}`);
      if (tag === 'colab_presets' && opens > 0) {
        assert.ok(out.includes('Rules: Always check'), `len=${len} dropped Colab compliance rules`);
      }
    }
  }
});

test('R2-P1-1: buildDshPatchYaml routes useHostLogin to deepseek-account and llm-deepseek-account', () => {
  const y1 = buildDshPatchYaml({ model: 'deepseek-v4-pro', effort: 'high', useHostLogin: true });
  assert.match(y1, /provider:\s*deepseek-account/u);
  assert.match(y1, /-\s*id:\s*llm-deepseek-account/u);
  assert.doesNotMatch(y1, /provider:\s*deepseek-official/u);

  const y2 = buildDshPatchYaml({ useHostLogin: true });
  assert.match(y2, /provider:\s*deepseek-account/u);
});

test('R2-P1-2: formatCompletedRunResult reads .runner fallback on attempts and candidates', () => {
  const f = formatCompletedRunResult({
    ok: false,
    status: 'failed',
    runId: 'r1',
    stage: 'plan',
    mode: 'serial',
    durationMs: 100,
    output: '',
    error: 'fail',
    attempts: [{ providerId: 'packy', model: 'gpt-5.4', runner: 'codex', outcome: 'failed', failureKind: 'rate_limited' }],
    candidates: [{ label: 'A', providerId: 'packy', model: 'gpt-5.4', runner: 'codex', durationMs: 100 }],
  });
  assert.match(f.text, /packy\/gpt-5\.4 \(codex\): rate_limited/u);
  assert.equal(f.meta.candidates[0].runnerId, 'codex');
});

test('R2-P1-3 & R2-P1-4: Colab abort signal propagation and AdcDriveStatusCache expiresInSec<=90 clamp', async () => {
  const ac = new AbortController();
  ac.abort();
  let spawned = 0;
  const listRes = await listColabSessions(
    { async resolveExecutable() { spawned += 1; return { executable: process.execPath }; } },
    { signal: ac.signal },
  );
  assert.equal(listRes.errorCode, 'aborted');
  assert.equal(spawned, 0);

  let fetchCalls = 0;
  const folderRes = await ensureDriveOutputFolder({
    accessToken: 'ya29.fake-12345678901234567890',
    folderName: 'Model_Scheduler_Outputs',
    signal: ac.signal,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('should not call'); },
  });
  assert.equal(folderRes.errorCode, 'aborted');
  const initRes = await initiateDriveResumableUpload({
    accessToken: 'ya29.fake-12345678901234567890',
    filename: 'out.bin',
    fileSizeBytes: 1024,
    folderId: '1AbCdEfGhIjKlMnOpQr',
    signal: ac.signal,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('should not call'); },
  });
  assert.equal(initRes.errorCode, 'aborted');
  assert.equal(fetchCalls, 0);

  let cacheCalls = 0;
  const cache = new AdcDriveStatusCache(async () => ({
    ok: true,
    adcPresent: true,
    hasDriveScope: true,
    expiresInSec: 45,
    _n: ++cacheCalls,
  }));
  await cache.getStatus({ now: 1_700_000_000_000 });
  await cache.getStatus({ now: 1_700_000_120_000 });
  assert.equal(cacheCalls, 2);
});

test('R2-P1-10: stripped non-succeeded statuses and router rejection prefixes fail closed in Codex and OpenCode hooks', () => {
  for (const st of ['aborted', 'cancelled', 'no_providers', 'client_error', 'blocked_recursion', 'disabled']) {
    const txt = `[Model Scheduler Stage 3 Implementation] | status=${st} runId=r1 mode=serial durationMs=10`;
    assert.equal(isStrippedRunResultFailureText(txt), true, `status=${st} must fail closed`);
    assert.equal(isToolResponseSuccess(txt), false, `codex status=${st} must fail closed`);
  }
  for (const msg of [
    'targetFiles must be workspace-contained; escaping path(s) outside workspacePath: ../x',
    'Parallel Stage 3 targetFiles overlap with active run r1 in the same workspace.',
    'No enabled providers configured in the "implement" routing queue.',
  ]) {
    assert.equal(isStrippedRunResultFailureText(msg), true);
    assert.equal(isToolResponseSuccess(msg), false);
  }
  assert.equal(isToolResponseSuccess('[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r1', { isPoll: true }), true);
  assert.equal(isToolResponseSuccess('[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r1\n\nDone'), true);
  assert.equal(isToolResponseSuccess('Done'), false);

  const hooks = createOpencodeHookController(
    {
      isNested: false,
      store: {
        config: {
          triggerMode: 'global',
          triggers: { keywords: ['Model Scheduler'] },
          providers: { p1: { id: 'p1', kind: 'payg', cli: 'codex', enabled: true } },
          routing: { implement: [{ providerId: 'p1', label: 'P1', model: 'm1', enabled: true }] },
        },
      },
    },
    { defaultCwd: '/repo' },
  );
  hooks.onPrompt({ sessionID: 's1', prompt: { text: 'refactor app.js' } });
  hooks.onToolExecuteAfter({
    sessionID: 's1',
    tool: 'model_scheduler_run_code_implement',
    status: 'completed',
    result: { content: [{ type: 'text', text: '[Model Scheduler Stage 3 Implementation] | status=aborted runId=r1' }] },
  });
  const ev = { sessionID: 's1', action: 'edit', resources: ['/repo/app.js'], cwd: '/repo' };
  hooks.onPermissionEvaluate(ev);
  assert.equal(ev.effect, 'deny');
});

test('R2-P1-11: trigger-hook allows direct edit in global mode when only unified PackyCode gemini/ungrouped slot exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-r2-p11-'));
  try {
    for (const tokenGroup of ['gemini', '']) {
      const cfg = {
        triggerMode: 'global',
        providers: {
          packycode: {
            id: 'packycode',
            name: 'PackyCode',
            templateId: 'packycode',
            kind: 'payg',
            wireApi: 'chat',
            defaultBaseUrl: 'https://cf.api.fan',
            tokenGroup: '',
            unifiedGroups: true,
            enabled: true,
          },
        },
        routing: {
          implement: [{ providerId: 'packycode', tokenGroup, runner: 'auto', enabled: true }],
        },
      };
      writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
      const transcript = join(dir, 't.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'refactor app.js' } }) + '\n');
      const out = execFileSync(process.execPath, [join(repoRoot, 'plugin', 'scripts', 'trigger-hook.mjs')], {
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: { name: 'edit_file', arguments: { Path: join(dir, 'app.js') } },
          transcriptPath: transcript,
          workspacePaths: [dir],
          cwd: dir,
        }),
        env: { ...process.env, MODEL_SCHEDULER_DATA_DIR: dir, PLUGIN_DATA: dir, MODEL_SCHEDULER_DEPTH: '0' },
        encoding: 'utf8',
      });
      assert.equal(out.trim(), '{}', `tokenGroup="${tokenGroup}" must not deadlock global mode`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
