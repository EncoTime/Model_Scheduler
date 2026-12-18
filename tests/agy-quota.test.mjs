import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateAgyQuotaGate, matchQuotaGroup, parseAgyUsageJson } from '../src/server/agy-quota.mjs';

test('parseAgyUsageJson parses quota buckets and evaluates reserve gate accurately', () => {
  const sample = JSON.stringify({
    quotas: [
      { group: 'Claude & GPT', window: '5h', remaining_percent: 3, reset_at: '2026-12-17T18:00:00Z' },
      { group: 'Claude & GPT', window: 'weekly', remaining_percent: 40, reset_at: '2026-12-22T00:00:00Z' },
      { group: 'Gemini Pro', window: '5h', remaining_percent: 78, reset_at: '2026-12-17T18:00:00Z' },
    ],
  });

  const groups = parseAgyUsageJson(sample);
  assert.equal(groups.length, 2);

  const claudeGroup = matchQuotaGroup(groups, 'Claude Opus 5.5 (thinking)');
  assert.equal(claudeGroup.group, 'Claude & GPT');
  assert.equal(claudeGroup.minRemainingPercent, 3);

  const gateBlocked = evaluateAgyQuotaGate({ ok: true, groups }, 'Claude Opus 5.5 (thinking)', 5);
  assert.equal(gateBlocked.allowed, false);
  assert.equal(gateBlocked.resetAt, '2026-12-17T18:00:00.000Z');

  const gateAllowed = evaluateAgyQuotaGate({ ok: true, groups }, 'Gemini 4 Neon (High)', 5);
  assert.equal(gateAllowed.allowed, true);
  assert.equal(gateAllowed.remainingPercent, 78);
});

test('parseAgyUsageJson parses real nested command.data.groups[].buckets[] with remaining_fraction', () => {
  const realPayload = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response:
      'Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-24T04:00:52Z\nGemini Models\tFive Hour Limit Remaining\t49%\t2026-12-17T09:00:52Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.87168914,
                reset_time: '2026-12-24T04:00:52Z',
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.48675659,
                reset_time: '2026-12-17T09:00:52Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  const groups = parseAgyUsageJson(realPayload);
  assert.equal(groups.length, 2);

  const gemini = groups.find((g) => g.group === 'Gemini Models');
  assert.ok(gemini);
  assert.equal(gemini.minRemainingPercent, 49);
  // 5h sorted before weekly
  assert.equal(gemini.windows[0].window, '5h');
  assert.equal(gemini.windows[0].remainingPercent, 49);
  assert.equal(gemini.windows[1].window, 'weekly');
  assert.equal(gemini.windows[1].remainingPercent, 87);

  const partner = groups.find((g) => g.group === 'Claude and GPT Models');
  assert.ok(partner);
  assert.equal(partner.minRemainingPercent, 100);
  assert.equal(partner.windows[0].window, '5h');
  assert.equal(partner.windows[0].remainingPercent, 100);
  assert.equal(partner.windows[1].window, 'weekly');
  assert.equal(partner.windows[1].remainingPercent, 100);

  const gatePartner = evaluateAgyQuotaGate({ ok: true, groups }, 'Claude Opus 5.5', 5);
  assert.equal(gatePartner.allowed, true);
  assert.equal(gatePartner.group, 'Claude and GPT Models');
  assert.equal(gatePartner.remainingPercent, 100);
});
