import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ModelSchedulerCodexService } from '../adapters/codex/src/host/service.mjs';
import { ModelSchedulerHermesService } from '../adapters/hermes/src/host/service.mjs';
import { syncAfterKeysAdded } from '#core/key-sync.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Round-3 v3.4.4 sandbox audit regression suite (0 P0 + 3 P1 + AGY parity)', () => {
  it('R3-P1-1: app_manage_keys add & syncAfterKeysAdded honor live canWrite() against TOCTOU active runs (plus AGY parity)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r3-toctou-'));
    const origFetch = globalThis.fetch;
    try {
      const svc = new ModelSchedulerCodexService({ dataDir: tmp, pluginRoot: tmp });
      await svc.init();
      const added = await svc.store.addProvider({
        name: 'Custom HTTP',
        kind: 'payg',
        baseUrl: 'https://example.test/v1',
        wireApi: 'chat',
        enabled: true,
      });

      let active = false;
      svc.router.getActiveRunsSummary = () => (active ? [{ id: 'run-1', stage: 'implement' }] : []);

      let resolveFetch;
      const fetchGate = new Promise((r) => {
        resolveFetch = r;
      });
      globalThis.fetch = async () => {
        await fetchGate;
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const pending = svc.callAppEndpoint('app_manage_keys', {
        providerId: added.id,
        action: 'add',
        secret: 'sk-r3-toctou-1234567890',
        label: 'k1',
      });
      await new Promise((r) => setTimeout(r, 25));
      active = true;
      resolveFetch();
      const res = await pending;

      assert.equal(res.ok, true);
      assert.equal(res.autoSync?.configWriteSkipped, true);
      const pubKey = res.keys[added.id][0];
      assert.notEqual(pubKey.status, 'healthy');
      assert.deepEqual(res.config.providers[added.id].fetchedModels, []);
      await svc.shutdown();

      // Direct syncAfterKeysAdded canWrite: () => false check for PackyCode batchUpdateKeyMeta & recordKeyOutcome
      let outcomeCalled = false;
      let batchCalled = false;
      const fakeStore = {
        config: {
          providers: {
            packy: { id: 'packy', name: 'PackyCode', kind: 'payg', baseUrl: 'https://www.packyapi.com/v1' },
          },
          failover: {},
        },
        secrets: {
          keys: {
            packy: [{ id: 'pk1', secret: 'sk-packy-r3', tokenGroup: '', groupSource: '', label: 'k1' }],
          },
        },
        getAllSecretValues: () => ['sk-packy-r3'],
        getBalanceAuth: () => ({}),
        recordKeyOutcome: async () => {
          outcomeCalled = true;
        },
        batchUpdateKeyMeta: async () => {
          batchCalled = true;
        },
      };
      const sum = await syncAfterKeysAdded({
        store: fakeStore,
        providerId: 'packy',
        addedKeyIds: ['pk1'],
        providerBalanceCache: {
          refreshKeysIncremental: async () => ({
            ok: true,
            queriedResults: {
              pk1: { ok: true, tokenName: 'Tok1', directGroup: 'codex', directGroups: ['codex'] },
            },
          }),
        },
        canWrite: () => false,
        fetchImpl: async () =>
          new Response(JSON.stringify({ success: true, data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      assert.equal(sum.configWriteSkipped, true);
      assert.equal(outcomeCalled, false);
      assert.equal(batchCalled, false);

      // AGY 6-platform parity check
      const agySrc = readFileSync(join(rootDir, 'adapters/agy/src/index.mjs'), 'utf8');
      assert.match(agySrc, /const canWriteNow = \(\) => router\.getActiveRunsSummary\(\)\.length === 0;/u);
      assert.match(agySrc, /syncAfterKeysAdded\(\{[\s\S]{0,400}canWrite: \(\) => router\.getActiveRunsSummary\(\)\.length === 0/u);
      assert.match(agySrc, /syncPackyConsoleGroups\(\{[\s\S]{0,300}canWrite: \(\) => router\.getActiveRunsSummary\(\)\.length === 0/u);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R3-P1-2: saveRoutingLocked finally re-enables all routingSaving-gated controls after mid-flight re-render + error', async () => {
    const routingSrc = readFileSync(join(rootDir, 'packages/ui/src/tabs/routing.js'), 'utf8');
    const startIdx = routingSrc.indexOf('const saveRoutingLocked = async');
    const endIdx = routingSrc.indexOf('function renderQuotasTab()', startIdx);
    assert.ok(startIdx >= 0 && endIdx > startIdx);
    const snippet = routingSrc.slice(startIdx, endIdx).replace('const saveRoutingLocked =', 'return');

    const attrs = {
      'data-stage-mode': { disabled: true },
      'data-stage-concurrency': { disabled: true },
      'data-stage-prompt-toggle': { disabled: true },
      'data-scenario-toggle': { disabled: true },
    };
    const byIdMap = {
      'toggle-workflow-enabled': { disabled: true },
      'toggle-direct-model-enabled': { disabled: true },
      'btn-save-stage-prompts': { disabled: true },
    };
    const uiState = {
      tab: 'routing',
      stateEpoch: 1,
      routingSaving: false,
      inFlightMutations: 0,
      pendingToolResult: null,
      pendingRenderAfterEdit: false,
      dragging: false,
      editingSlot: null,
      data: { config: {} },
    };
    const panelRoot = {
      querySelectorAll(sel) {
        return Object.entries(attrs)
          .filter(([k]) => sel.includes(k))
          .map(([, v]) => v);
      },
    };
    const factory = new Function(
      'uiState',
      'bumpStateEpoch',
      'panelRoot',
      'byId',
      'callTool',
      'showToast',
      'tr',
      'renderAfterMutation',
      'isConfigLockedError',
      'syncActiveRunsAfterLockError',
      'isConfigLockedByActiveRun',
      'isEditingFormInput',
      'flushDeferredEditUpdates',
      'extensions',
      snippet,
    );
    const staleTrigger = { disabled: false, isConnected: false };
    const saveRoutingLocked = factory(
      uiState,
      () => ++uiState.stateEpoch,
      panelRoot,
      (id) => byIdMap[id] || null,
      async () => {
        // Simulate mid-flight re-render detaching trigger and disabling all controls
        for (const el of Object.values(attrs)) el.disabled = true;
        for (const el of Object.values(byIdMap)) el.disabled = true;
        throw new Error('RPC timeout');
      },
      () => {},
      (k) => k,
      () => {},
      () => false,
      async () => {},
      () => false,
      () => false,
      () => {},
      {},
    );
    const ok = await saveRoutingLocked({ workflowEnabled: false }, 'toastOk', staleTrigger);
    assert.equal(ok, false);
    assert.equal(uiState.routingSaving, false);
    for (const [k, el] of Object.entries(attrs)) {
      assert.equal(el.disabled, false, `${k} stayed stuck disabled`);
    }
    for (const [id, el] of Object.entries(byIdMap)) {
      assert.equal(el.disabled, false, `${id} stayed stuck disabled`);
    }
  });

  it('R3-P1-3: Codex and Hermes app_import_config await _onImportConfigReset and return fresh directGateway snapshot', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ms-r3-import-gw-'));
    try {
      for (const Cls of [ModelSchedulerCodexService, ModelSchedulerHermesService]) {
        const svc = new Cls({
          dataDir: join(tmp, Cls.name),
          pluginRoot: tmp,
          env: { ...process.env, MODEL_SCHEDULER_DEPTH: '0' },
        });
        await svc.init();
        try {
          const exported = await svc.callAppEndpoint('app_export_config', { includeSecrets: false });
          assert.equal(exported.ok, true);
          const enablePayload = structuredClone(exported.backup || exported.payload || exported.data);
          enablePayload.config.routing.directModelEnabled = true;
          const impOn = await svc.callAppEndpoint('app_import_config', {
            backup: enablePayload,
          });
          assert.equal(impOn.ok, true);
          assert.equal(impOn.directGateway?.running, true, `${Cls.name} import ON returned stale running=false`);
          assert.ok(impOn.directGateway?.v1BaseUrl, `${Cls.name} import ON missing v1BaseUrl`);

          const disablePayload = structuredClone(enablePayload);
          disablePayload.config.routing.directModelEnabled = false;
          const impOff = await svc.callAppEndpoint('app_import_config', {
            backup: disablePayload,
          });
          assert.equal(impOff.ok, true);
          assert.equal(impOff.directGateway?.running, false, `${Cls.name} import OFF returned stale running=true`);
        } finally {
          await svc.shutdown();
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
