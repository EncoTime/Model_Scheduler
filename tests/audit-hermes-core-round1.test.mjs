import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { isToolResponseSuccess } from '#codex/host/hook.mjs';
import { buildDiagnosticsReport } from '#core/diagnostics.mjs';
import { buildColabPresetsBlock, detectUserOptOut } from '#core/triggers-core.mjs';
import { createDshExtensions } from '#dsh/client/dsh-extensions.js';
import { SchedulerStore as DshStore } from '#dsh/store.mjs';
import { createHermesBridgeHandler } from '#hermes/host/bridge.mjs';
import { ModelSchedulerHermesService } from '#hermes/host/service.mjs';
import { countEligibleStageModels } from '#hermes/store.mjs';
import { HERMES_PLATFORM_PROFILE, createHermesExtensions } from '#hermes/ui/hermes-extensions.js';
import { createOpencodeHookController } from '#opencode/host/hooks.mjs';
import { createPiExtension } from '#pi/host/extension.mjs';

const stubApi = {
  byId: () => null,
  idAttrs: () => '',
  uiState: { data: {} },
  tr: (k) => k,
  esc: (s) => s,
  callTool: async () => ({}),
  runMutation: async () => {},
  showToast: () => {},
  render: () => {},
  renderAfterMutation: () => {},
  isEditingFormInput: () => false,
  syncHeaderHealth: () => {},
  translateServerMessage: (_, s) => s,
  topUpdateBtn: null,
  FALLBACK_VERSION: '3.3.2',
};

describe('Round-1 shared core, hooks, and UI regressions', () => {
  it('R1-P1-8: non-builtin Antigravity subscription locks wireApi and keeps Stage 3 & Global Mode working', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-core-r1-agy-wire-'));
    const svc = new ModelSchedulerHermesService({ dataDir: join(dir, 'd') });
    const bridge = createHermesBridgeHandler({ env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' } });
    try {
      await svc.init();
      const agy = await svc.store.addProvider({ templateId: 'agy', name: 'Antigravity', wireApi: 'gemini' });
      assert.equal(agy.wireApi, 'chat');

      const patched = await svc.store.updateProvider(agy.id, { wireApi: 'gemini' });
      assert.equal(patched.wireApi, 'chat');

      await svc.store.updateRouting({
        plan: [{ id: 'p1', providerId: agy.id, model: 'gemini-2.5-pro', enabled: true, runner: 'auto' }],
        implement: [{ id: 'i1', providerId: agy.id, model: 'gemini-2.5-pro', enabled: true, runner: 'auto' }],
      });
      await svc.store.updateTriggerMode('global');

      assert.equal(
        countEligibleStageModels(svc.store.config.routing.implement, svc.store.config.providers, {
          mode: 'parallel',
          preferCliOnly: true,
        }),
        1,
      );
      const summary = await svc.getRoutingSummary();
      assert.equal(Boolean(summary.data.plan[0].httpOnly), false);

      const hookRes = await bridge.handle('hook.tool_before_call', {
        dataDir: join(dir, 'd'),
        sessionId: 's1',
        toolName: 'write_file',
        cwd: dir,
        args: { path: join(dir, 'src', 'app.js') },
      });
      assert.match(hookRes.block || '', /Global Mode/u);
    } finally {
      await bridge.shutdown();
      await svc.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R1-P1-9: Hermes builtinProviderId empty string is NOT coerced to agy', () => {
    assert.equal(HERMES_PLATFORM_PROFILE.builtinProviderId, '');
    assert.equal((HERMES_PLATFORM_PROFILE?.builtinProviderId ?? 'agy') === 'agy', false);
  });

  it('R1-P1-10: custom PAYG provider named "AGY" does not hijack quota card, diagnostics, or DSH subscription list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-core-r1-agy-id-'));
    try {
      const hs = new DshStore(join(dir, 'd'));
      await hs.init();
      const payg = await hs.addProvider({ templateId: 'custom', name: 'AGY', baseUrl: 'https://relay.example.com/v1' });
      const sub = await hs.addProvider({ templateId: 'agy', name: 'Antigravity' });
      assert.equal(payg.id, 'agy');
      assert.notEqual(sub.id, 'agy');

      const dshExt = createDshExtensions(stubApi);
      const subs = dshExt.keys.getSubscriptionProviders(hs.getConfig());
      assert.deepEqual(subs.map((p) => p.kind), ['subscription', 'subscription']);
      assert.deepEqual(subs.map((p) => p.cli), ['dsh', 'agy']);

      const hext = createHermesExtensions(stubApi);
      await hs.updateProvider(sub.id, { enabled: false });
      assert.equal(hext.routing.isAgyQuotaVisible({ config: hs.getConfig(), clis: { agy: { installed: false } } }), false);
      await hs.updateProvider(sub.id, { enabled: true });
      await hs.updateProvider(payg.id, { enabled: false });
      assert.equal(hext.routing.isAgyQuotaVisible({ config: hs.getConfig(), clis: { agy: { installed: true } } }), true);

      const diag = buildDiagnosticsReport({
        pluginVersion: '3.3.2',
        config: hs.getConfig(),
        publicKeys: {},
        cliStates: {},
        runs: [],
        secrets: [],
      });
      assert.equal('agyExecMode' in diag.providers[payg.id], false);
      assert.equal('agyExecMode' in diag.providers[sub.id], true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('R1-P1-11: detectUserOptOut rejects negated bypass warnings and matches 不用插件 + smart apostrophes', () => {
    assert.equal(detectUserOptOut("Make sure you don't skip model scheduler"), false);
    assert.equal(detectUserOptOut("Don't bypass ms"), false);
    assert.equal(detectUserOptOut('不要跳过 Model Scheduler'), false);
    assert.equal(detectUserOptOut('请勿禁用 ms'), false);
    assert.equal(detectUserOptOut('不用插件 直接改 src/app.js'), true);
    assert.equal(detectUserOptOut('不使用 Model Scheduler'), true);
    assert.equal(detectUserOptOut('don\u2019t use ms'), true);
  });

  it('R1-P1-12: compact Colab presets block includes confirmStart/confirmSave matching its own Rules line', () => {
    const out = buildColabPresetsBlock(
      {
        colabMonitor: {
          enabled: true,
          presets: [{
            id: 'p1', name: 'GPU', enabled: true, keywords: ['run gpu'],
            accelerator: 'A100', confirmBeforeStart: false, confirmSavePathBeforeRun: true,
          }],
        },
      },
      { compact: true },
    );
    assert.match(out, /confirmStart=false/u);
    assert.match(out, /confirmSave=true/u);
  });

  it('R1-P1-4: Codex, OpenCode, and Pi hooks fail closed on stripped errors, null, empty string, and {}', async () => {
    const errText = '`spec` must be a non-empty string for implementation.';
    assert.equal(isToolResponseSuccess(errText), false);
    assert.equal(isToolResponseSuccess(null), false);
    assert.equal(isToolResponseSuccess(''), false);
    assert.equal(isToolResponseSuccess({}), false);
    assert.equal(
      isToolResponseSuccess('[Model Scheduler Stage 3 Implementation] | status=succeeded runId=r1\n\nOk'),
      true,
    );

    const svc = {
      isNested: false,
      init: async () => {},
      reloadAndSync: async () => {},
      store: {
        config: {
          triggerMode: 'global',
          triggers: [],
          providers: { p1: { id: 'p1', enabled: true, kind: 'payg', cli: 'codex', defaultModel: 'gpt-5' } },
          routing: { implement: [{ id: 'i1', providerId: 'p1', model: 'gpt-5', enabled: true, runner: 'codex' }] },
        },
      },
    };
    const oc = createOpencodeHookController(svc, { defaultCwd: '/ws' });
    oc.onPrompt({ sessionID: 's1', prompt: { text: 'Fix src/app.js' } });
    oc.onToolExecuteAfter({ tool: 'model_scheduler_run_code_implement', status: 'completed', sessionID: 's1', result: { content: errText } });
    const ev = { action: 'write', sessionID: 's1', cwd: '/ws', resources: ['/ws/src/app.js'] };
    oc.onPermissionEvaluate(ev);
    assert.equal(ev.effect, 'deny');

    const handlers = {};
    createPiExtension({ service: svc, env: { MODEL_SCHEDULER_DEPTH: '0' } })({
      registerTool() {},
      registerCommand() {},
      on(n, f) { handlers[n] = f; },
    });
    await handlers.before_agent_start({ prompt: 'Fix src/app.js' });
    await handlers.tool_result({ toolName: 'run_code_implement', content: [{ type: 'text', text: errText }] });
    const piRes = await handlers.tool_call({ toolName: 'write', input: { path: 'src/app.js' } }, { cwd: '/ws' });
    assert.equal(piRes?.block, true);
  });

  it('P2: formatInfoTipBodyHtml preserves bold lead-in on English/Latin packyStrictCliNotice', async () => {
    const src = await readFile(join(process.cwd(), 'packages', 'ui', 'src', 'controller.js'), 'utf8');
    const fn = src.match(/function formatInfoTipBodyHtml\(cleanText\)\s*\{[\s\S]*?\n\}/u)[0];
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const fmt = new Function('esc', `${fn}; return formatInfoTipBodyHtml;`)(esc);
    const en = JSON.parse(await readFile(join(process.cwd(), 'packages', 'ui', 'src', 'locales-core', 'en.json'), 'utf8'));
    const la = JSON.parse(await readFile(join(process.cwd(), 'packages', 'ui', 'src', 'locales-core', 'la.json'), 'utf8'));
    assert.match(fmt(en.packyStrictCliNotice), /<strong class="info-tip-lead">No direct HTTP:/u);
    assert.match(fmt(la.packyStrictCliNotice), /<strong class="info-tip-lead">Nullum HTTP directum:/u);
  });
});
