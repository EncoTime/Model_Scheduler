import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

import { isToolResponseSuccess } from '#codex/host/hook.mjs';
import { AdcDriveStatusCache, getAdcDriveStatus } from '#core/colab-drive.mjs';
import { formatCompletedRunResult } from '#core/host-service.mjs';
import { createDeltaRedactor } from '#core/redactor.mjs';
import { runChildProcess } from '#core/runners/base.mjs';
import { resolveSlotCooldownModelKey } from '#core/store.mjs';
import { isStrippedRunResultFailureText } from '#core/triggers-core.mjs';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';

test('R3-P0-1: runChildProcess honors redactStdout:false for ya29. tokens while keeping default redaction', async () => {
  const token = 'ya29.a0AfH6SMBx7RealGoogleOAuthAccessToken1234567890abcdef';
  const rDefault = await runChildProcess({
    executable: process.execPath,
    args: ['-e', `console.log(${JSON.stringify(token)})`],
    cwd: process.cwd(),
    timeoutMs: 5000,
  });
  assert.equal(rDefault.stdout.trim(), 'ya29.[redacted]');

  const rRaw = await runChildProcess({
    executable: process.execPath,
    args: ['-e', `console.log(${JSON.stringify(token)})`],
    cwd: process.cwd(),
    timeoutMs: 5000,
    redactStdout: false,
  });
  assert.equal(rRaw.stdout.trim(), token);

  const src = fs.readFileSync('packages/core/src/colab-drive.mjs', 'utf8');
  assert.match(src, /print-access-token[\s\S]{0,160}redactStdout:\s*false/u);
});

test('R3-P1-1: createDeltaRedactor handles >=1062-char upload_id= split and leftmost nested ya29.-sk- tokens', () => {
  const u =
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=' +
    'B'.repeat(1100) +
    'UPTAIL999 done';
  const d1 = createDeltaRedactor([]);
  const o1 = d1.write(u.slice(0, 1150)) + d1.write(u.slice(1150)) + d1.flush();
  assert.equal(o1.includes('UPTAIL999'), false);
  assert.match(o1, /upload_id=\[redacted\] done$/u);

  const d2 = createDeltaRedactor([]);
  const o2 = d2.write('ya29.1234567890abcde-sk-' + 'A'.repeat(1100)) + d2.write('TAIL ') + d2.flush();
  assert.equal(o2.includes('1234567890abcde'), false);
  assert.equal(o2.includes('TAIL'), false);
  assert.match(o2, /\[redacted\] $/u);
});

test('R3-P1-2: stripped Stage 3 succeeded header allows Stage 4 edits even when body mentions status=200 or is still running', () => {
  const formatted = formatCompletedRunResult(
    {
      ok: true,
      status: 'succeeded',
      runId: 'run-r3',
      stage: 'implement',
      mode: 'serial',
      durationMs: 1200,
      output: 'Updated src/health.js to return status=200 and verified background worker is still running.',
    },
    { includeHeader: true },
  );
  assert.equal(isStrippedRunResultFailureText(formatted.text), false);
  assert.equal(
    isToolResponseSuccess({ isError: false, content: [{ type: 'text', text: formatted.text }] }),
    true,
  );

  const hooks = createOpencodeHookController({
    store: {
      config: {
        triggerMode: 'global',
        triggers: ['Model Scheduler'],
        routing: { implement: [{ id: 's1', providerId: 'oa', enabled: true, runner: 'auto', model: 'gpt-5' }] },
        providers: { oa: { id: 'oa', enabled: true, kind: 'payg', wireApi: 'chat', defaultModel: 'gpt-5' } },
      },
    },
  });
  hooks.onToolExecuteAfter({
    sessionID: 's1',
    tool: 'model_scheduler_run_code_implement',
    status: 'completed',
    result: { isError: false, content: [{ type: 'text', text: formatted.text }] },
  });
  const perm = { sessionID: 's1', action: 'edit', resources: ['src/health.js'], effect: 'allow' };
  hooks.onPermissionEvaluate(perm);
  assert.equal(perm.effect, 'allow');

  // Verify genuine failure headers still fail closed
  assert.equal(
    isStrippedRunResultFailureText('[Model Scheduler Stage 3 Implementation] | status=aborted runId=r1'),
    true,
  );
});

test('R3-P1-4: AdcDriveStatusCache keeps 300s TTL on expiresInSec:null and bypasses burst guard on near-expired forceRefresh', async () => {
  const fakeRes = await getAdcDriveStatus({
    gcloudRunner: async () => ({ ok: true, stdout: 'ya29.fake-token-12345678901234567890' }),
    fetchImpl: async () =>
      new Response(JSON.stringify({ scope: 'https://www.googleapis.com/auth/drive.file', email: 'u@example.com' }), {
        status: 200,
      }),
  });
  assert.equal(fakeRes.expiresInSec, null);

  let nullCalls = 0;
  const cNull = new AdcDriveStatusCache(async () => ({
    ok: true,
    authenticated: true,
    hasDriveFileScope: true,
    expiresInSec: null,
    n: ++nullCalls,
  }));
  const t0 = 1_700_000_000_000;
  await cNull.getStatus({ now: t0 });
  await cNull.getStatus({ now: t0 + 1000 });
  await cNull.getStatus({ now: t0 + 2000 });
  assert.equal(nullCalls, 1);

  let shortCalls = 0;
  const cShort = new AdcDriveStatusCache(async () => ({
    ok: true,
    authenticated: true,
    hasDriveFileScope: true,
    expiresInSec: 45,
    n: ++shortCalls,
  }));
  await cShort.getStatus({ now: t0 });
  await cShort.getStatus({ forceRefresh: true, now: t0 + 2000 });
  assert.equal(shortCalls, 2);
});

test('R3-P1-5: getSlotStatusBadge is unified-PackyCode slot.tokenGroup-aware for cooldowns, keys, CLI, and Gemini Stage 3', () => {
  const src = fs.readFileSync('packages/ui/src/controller.js', 'utf8');
  const sliceFn = (n) => {
    const s = src.indexOf(`function ${n}(`);
    let d = 0;
    let i = src.indexOf('{', s);
    for (; i < src.length; i++) {
      if (src[i] === '{') d++;
      else if (src[i] === '}' && --d === 0) return src.slice(s, i + 1);
    }
    throw new Error(`Missing function ${n}`);
  };
  const legacyConstMatch = src.match(/const LEGACY_PACKY_FIXED_TEMPLATE_IDS_UI = [^;]+;/u);
  const code =
    (legacyConstMatch ? `${legacyConstMatch[0]}\n` : '') +
    [
      'isPackyProviderUi',
      'isUnifiedPackyProviderUi',
      'getPackyGroupUi',
      'isPackyGroupRestrictedUi',
      'isPackyRestrictedGroupUi',
      'getPackyGroupRequiredCliUi',
      'getPackyGroupRecommendedWireUi',
      'getPackyRequiredCliUi',
      'resolveSubscriptionCliUi',
      'getPreferredCliCandidatesUi',
      'isKeyUsableUi',
      'getSlotStatusBadge',
    ]
      .map(sliceFn)
      .join('\n') + '\ngetSlotStatusBadge;';

  const prov = {
    id: 'packy-1',
    name: 'PackyCode',
    kind: 'payg',
    enabled: true,
    templateId: 'packycode',
    unifiedGroups: true,
    tokenGroup: '',
    baseUrl: 'https://cf.api.fan',
    wireApi: 'chat',
    defaultModel: 'claude-sonnet-4-5',
  };
  const slotCc = { id: 's1', providerId: 'packy-1', tokenGroup: 'cc', model: 'claude-sonnet-4-5', runner: 'auto', enabled: true };
  const slotGem = { id: 's2', providerId: 'packy-1', tokenGroup: 'gemini', model: 'gemini-2.5-pro', runner: 'auto', enabled: true };
  const backendCdKey = `${slotCc.providerId}:${resolveSlotCooldownModelKey(slotCc, prov)}`;

  const makeBadgeFn = (cooldowns, keys) =>
    vm.runInNewContext(code, {
      URL,
      extensions: undefined,
      tr: (k) => k,
      esc: (s) => String(s ?? ''),
      cliDisplayName: (x) => x,
      uiState: {
        data: {
          config: { providers: { 'packy-1': prov } },
          cooldowns,
          keys: { 'packy-1': keys },
          clis: { codex: { installed: true }, claude: { installed: false } },
        },
      },
    });

  // Cooldown lookup finds group-qualified key and renders Clear Cooldown button
  const bCd = makeBadgeFn(
    { [backendCdKey]: { status: 'cooldown', remainingSec: 120 } },
    [{ id: 'k1', enabled: true, status: 'healthy', tokenGroup: 'cc', groupSource: 'console' }],
  )(slotCc, 'implement');
  assert.equal(bCd.state, 'err');
  assert.equal(bCd.html.includes('data-clear-cooldown'), true);

  // Without matching cc key, warns instead of using default key
  const bNoKey = makeBadgeFn(
    {},
    [{ id: 'k1', enabled: true, status: 'healthy', tokenGroup: 'default', groupSource: 'api' }],
  )(slotCc, 'implement');
  assert.equal(bNoKey.state, 'err');
  assert.equal(bNoKey.title, 'noKeyConfigured');

  // With matching cc key but missing claude CLI, warns missingCli
  const bNoCli = makeBadgeFn(
    {},
    [{ id: 'k1', enabled: true, status: 'healthy', tokenGroup: 'cc', groupSource: 'console' }],
  )(slotCc, 'implement');
  assert.equal(bNoCli.state, 'err');
  assert.equal(bNoCli.title, 'missingCli');

  // Unified Packy gemini slot in Stage 3 flags geminiPlanOnly
  const bGem = makeBadgeFn(
    {},
    [{ id: 'k2', enabled: true, status: 'healthy', tokenGroup: 'gemini', groupSource: 'console' }],
  )(slotGem, 'implement');
  assert.equal(bGem.state, 'err');
  assert.equal(bGem.title, 'geminiPlanOnly');
});
