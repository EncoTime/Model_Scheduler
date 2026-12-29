import assert from 'node:assert/strict';
import test from 'node:test';

import { createModelSchedulerLlmAdapter } from '#dsh/host/llm-adapter.mjs';

function makePackyStore({ slotGroup, keyGroup, autoGroups }) {
  return {
    config: {
      providers: {
        pk: {
          id: 'pk',
          name: 'Packy',
          kind: 'payg',
          templateId: 'packycode',
          baseUrl: 'https://cf.api.fan/v1',
          wireApi: 'chat',
          unifiedGroups: true,
          enabled: true,
        },
      },
      routing: {
        workflowEnabled: false,
        direct: [{ id: 's1', providerId: 'pk', model: 'gpt-4o', tokenGroup: slotGroup, label: 'Packy', enabled: true }],
      },
      failover: { maxProviderSwitches: 1, maxKeyRetriesPerProvider: 1 },
    },
    getAllSecretValues: () => ['sk-packy-r3-123456'],
    getProviderCooldown: () => null,
    setProviderCooldown: () => {},
    clearProviderCooldown: () => {},
    selectCandidateKeys: () => [
      {
        id: 'k1',
        label: 'K1',
        secret: 'sk-packy-r3-123456',
        enabled: true,
        tokenGroup: keyGroup,
        groupSource: 'api',
        autoGroups,
      },
    ],
    recordKeyOutcome: async () => {},
  };
}

test('R3-P1-3: DSH direct mode blocks unresolved PackyCode auto keys and allows resolved non-restricted auto keys', async () => {
  let hitsUnresolved = 0;
  const unresolved = createModelSchedulerLlmAdapter(
    { reloadAndSync: async () => {}, store: makePackyStore({ slotGroup: 'auto', keyGroup: 'auto', autoGroups: [] }) },
    () => null,
    { fetchImpl: async () => { hitsUnresolved += 1; return new Response('{}', { status: 403 }); } },
  );
  for await (const _ of unresolved.stream({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] })) {
    // consume stream
  }
  assert.equal(hitsUnresolved, 0);

  let hitsNull = 0;
  const nullAuto = createModelSchedulerLlmAdapter(
    { reloadAndSync: async () => {}, store: makePackyStore({ slotGroup: 'auto', keyGroup: 'auto', autoGroups: null }) },
    () => null,
    { fetchImpl: async () => { hitsNull += 1; return new Response('{}', { status: 403 }); } },
  );
  for await (const _ of nullAuto.stream({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] })) {
    // consume stream
  }
  assert.equal(hitsNull, 0);

  let hitsResolved = 0;
  const resolved = createModelSchedulerLlmAdapter(
    {
      reloadAndSync: async () => {},
      store: makePackyStore({ slotGroup: 'auto', keyGroup: 'auto', autoGroups: ['default'] }),
    },
    () => null,
    { fetchImpl: async () => { hitsResolved += 1; return new Response('{}', { status: 403 }); } },
  );
  for await (const _ of resolved.stream({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] })) {
    // consume stream
  }
  assert.equal(hitsResolved, 1);
});
