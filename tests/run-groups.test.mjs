import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ModelRouter, extractTaskTitle, extractWorkspaceName, sanitizeConversationId } from '#core/router.mjs';
import { SchedulerStore } from '#agy/store.mjs';
import { PAIRING_WINDOW_MS, groupRunsIntoSessions, groupRunsIntoTasks } from '#ui/run-groups.js';
import { readUiAppSource, readUiStylesSource } from './helpers/ui-source.mjs';

const iso = (minute) => new Date(Date.UTC(2026, 0, 1, 10, minute, 0)).toISOString();

test('groupRunsIntoTasks pairs plan + implement within 45 minutes and aggregates fields', () => {
  const runs = [
    {
      id: 'impl-1',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(25),
      completedAt: iso(26),
      hostSurface: 'app',
      taskTitle: 'Ship workbench',
      durationMs: 2000,
      changedFiles: ['src/ui/app.js', 'src/ui/styles.css'],
      usage: { input_tokens: 200, output_tokens: 40 },
      attempts: [],
    },
    {
      id: 'plan-1',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Ship workbench',
      durationMs: 1000,
      changedFiles: [],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      attempts: [],
    },
  ];

  const groups = groupRunsIntoTasks(runs);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.key, 'plan-1');
  assert.equal(g.index, 1);
  assert.equal(g.taskTitle, 'Ship workbench');
  assert.equal(g.startedAt, iso(0));
  assert.equal(g.latestAt, iso(26));
  assert.equal(g.totalDurationMs, 3000);
  assert.equal(g.status, 'succeeded');
  assert.equal(g.planRuns.length, 1);
  assert.equal(g.implementRuns.length, 1);
  assert.equal(g.totalRuns, 2);
  assert.equal(g.changedFilesCount, 2);
  assert.equal(g.sampleFile, 'app.js');
  assert.deepEqual(g.hostSurfaces, ['app']);
  assert.equal(g.totalInputTokens, 300);
  assert.equal(g.totalOutputTokens, 60);
});

test('groupRunsIntoTasks keeps multi-round implement retries together and deduplicates files', () => {
  const runs = [
    {
      id: 'plan-r',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Retry implementation',
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    {
      id: 'impl-r1',
      stage: 'implement',
      status: 'failed',
      startedAt: iso(5),
      completedAt: iso(6),
      hostSurface: 'app',
      taskTitle: 'Retry implementation',
      durationMs: 500,
      changedFiles: ['src/a.js', 'src/b.js'],
      usage: { input_tokens: 20, output_tokens: 10 },
    },
    {
      id: 'impl-r2',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      hostSurface: 'app',
      taskTitle: 'Retry implementation',
      durationMs: 700,
      changedFiles: ['src/a.js', 'src/c.js'],
      usage: { input_tokens: 30, output_tokens: 15 },
    },
  ];

  const groups = groupRunsIntoTasks(runs);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.status, 'succeeded');
  assert.equal(g.planRuns.length, 1);
  assert.equal(g.implementRuns.length, 2);
  assert.deepEqual(
    g.implementRuns.map((r) => r.id),
    ['impl-r2', 'impl-r1'],
  );
  assert.equal(g.totalRuns, 3);
  assert.equal(g.changedFilesCount, 3);
  assert.equal(g.sampleFile, 'a.js');
  assert.equal(g.totalDurationMs, 1300);
  assert.equal(g.totalInputTokens, 60);
  assert.equal(g.totalOutputTokens, 30);
});

test('groupRunsIntoTasks handles a standalone failed plan run with normalized status', () => {
  const groups = groupRunsIntoTasks([
    {
      id: 'plan-fail',
      stage: 'plan',
      status: 'client_error',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Broken plan',
      durationMs: Number.NaN,
      usage: { input_tokens: 'bad', output_tokens: null },
    },
  ]);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.status, 'failed');
  assert.equal(g.planRuns.length, 1);
  assert.equal(g.implementRuns.length, 0);
  assert.equal(g.totalRuns, 1);
  assert.equal(g.changedFilesCount, 0);
  assert.equal(g.sampleFile, '');
  assert.equal(g.totalDurationMs, 0);
  assert.equal(g.totalInputTokens, 0);
  assert.equal(g.totalOutputTokens, 0);
});

test('groupRunsIntoTasks pairs legacy runs by normalized taskTitle across long gaps and by window even when titles differ', () => {
  const matched = groupRunsIntoTasks([
    {
      id: 'p-match',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      hostSurface: 'app',
      taskTitle: '  Alpha   TASK ',
    },
    {
      id: 'i-match',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(120),
      hostSurface: 'app',
      taskTitle: 'alpha task',
    },
  ]);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].planRuns.length, 1);
  assert.equal(matched[0].implementRuns.length, 1);

  const mismatchedWithinWindow = groupRunsIntoTasks([
    {
      id: 'p-mismatch',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      hostSurface: 'app',
      taskTitle: 'Alpha task',
    },
    {
      id: 'i-mismatch',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      hostSurface: 'app',
      taskTitle: 'Beta task',
    },
  ]);
  assert.equal(mismatchedWithinWindow.length, 1);
  assert.equal(mismatchedWithinWindow[0].key, 'p-mismatch');
  assert.equal(mismatchedWithinWindow[0].isSessionGroup, false);
  assert.equal(mismatchedWithinWindow[0].conversationId, '');
  assert.equal(mismatchedWithinWindow[0].planRuns.length, 1);
  assert.equal(mismatchedWithinWindow[0].implementRuns.length, 1);
});

test('groupRunsIntoTasks splits by host surface and by gap beyond the pairing window', () => {
  assert.equal(PAIRING_WINDOW_MS, 45 * 60 * 1000);

  const surfaceSplit = groupRunsIntoTasks([
    { id: 'p-app', stage: 'plan', status: 'succeeded', startedAt: iso(0), hostSurface: 'app', taskTitle: 'Surface test' },
    { id: 'i-cli', stage: 'implement', status: 'succeeded', startedAt: iso(5), hostSurface: 'cli', taskTitle: 'Surface test' },
  ]);
  assert.equal(surfaceSplit.length, 2);

  const atBoundary = groupRunsIntoTasks([
    { id: 'p-boundary', stage: 'plan', status: 'succeeded', startedAt: iso(0), hostSurface: 'app', taskTitle: 'Boundary' },
    { id: 'i-boundary', stage: 'implement', status: 'succeeded', startedAt: iso(45), hostSurface: 'app' },
  ]);
  assert.equal(atBoundary.length, 1);

  const pastBoundary = groupRunsIntoTasks([
    { id: 'p-late', stage: 'plan', status: 'succeeded', startedAt: iso(0), hostSurface: 'app', taskTitle: 'Late' },
    { id: 'i-late', stage: 'implement', status: 'succeeded', startedAt: iso(46), hostSurface: 'app' },
  ]);
  assert.equal(pastBoundary.length, 2);
});

test('groupRunsIntoTasks returns stable keys, newest-first order, and 1-based chronological indexes', () => {
  const runs = [
    { id: 'i-new', stage: 'implement', status: 'succeeded', startedAt: iso(130), hostSurface: 'app', taskTitle: 'Task new' },
    { id: 'p-new', stage: 'plan', status: 'succeeded', startedAt: iso(120), hostSurface: 'app', taskTitle: 'Task new' },
    { id: 'm-mid', stage: 'implement', status: 'failed', startedAt: iso(60), hostSurface: 'app', taskTitle: 'Standalone' },
    { id: 'i-old', stage: 'implement', status: 'succeeded', startedAt: iso(5), hostSurface: 'app', taskTitle: 'Task old' },
    { id: 'p-old', stage: 'plan', status: 'succeeded', startedAt: iso(-5), hostSurface: 'app', taskTitle: 'Task old' },
  ];

  const groups = groupRunsIntoTasks(runs);
  assert.deepEqual(
    groups.map((g) => g.key),
    ['p-new', 'm-mid', 'p-old'],
  );
  assert.deepEqual(
    groups.map((g) => g.index),
    [3, 2, 1],
  );
  assert.deepEqual(
    groups.map((g) => g.latestAt),
    [iso(130), iso(60), iso(5)],
  );

  // Same logical runs in a different input order retain the same stable key.
  const reversed = groupRunsIntoTasks([...runs].reverse());
  assert.deepEqual(
    reversed.map((g) => g.key),
    ['p-new', 'm-mid', 'p-old'],
  );
});

test('groupRunsIntoSessions groups same conversationId across long gaps, surfaces, and differing titles', () => {
  assert.equal(groupRunsIntoSessions, groupRunsIntoTasks);
  const convId = 'conv-12345678-aaaa-bbbb-cccc-1234567890ab';
  const groups = groupRunsIntoSessions([
    {
      id: 'p-1',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(2),
      hostSurface: 'app',
      taskTitle: 'Initial plan title',
      durationMs: 100,
    },
    {
      id: 'i-1',
      conversationId: ` ${convId}\n `,
      stage: 'implement',
      status: 'failed',
      startedAt: iso(150),
      completedAt: iso(155),
      hostSurface: 'cli',
      taskTitle: 'Completely different implement title',
      durationMs: 250,
    },
    {
      id: 'p-2',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(200),
      completedAt: iso(205),
      hostSurface: 'ide',
      taskTitle: 'Follow-up plan title',
      durationMs: 150,
    },
  ]);

  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.key, `conv:${convId}`);
  assert.equal(g.isSessionGroup, true);
  assert.equal(g.conversationId, convId);
  assert.equal(g.totalRuns, 3);
  assert.equal(g.planRuns.length, 2);
  assert.equal(g.implementRuns.length, 1);
  assert.equal(g.latestAt, iso(205));
  assert.equal(g.status, 'succeeded');
  assert.equal(g.totalDurationMs, 500);
  assert.deepEqual(g.hostSurfaces, ['app', 'cli', 'ide']);
});

test('groupRunsIntoSessions splits distinct conversationIds even 1 minute apart and mixes with legacy runs', () => {
  const groups = groupRunsIntoSessions([
    {
      id: 'leg-p',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Legacy task',
    },
    {
      id: 'conv-a-p',
      conversationId: 'conv-A',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(2),
      completedAt: iso(3),
      hostSurface: 'app',
      taskTitle: 'Session A',
    },
    {
      id: 'conv-b-i',
      conversationId: 'conv-B',
      stage: 'implement',
      status: 'failed',
      startedAt: iso(3),
      completedAt: iso(4),
      hostSurface: 'app',
      taskTitle: 'Session B',
    },
    {
      id: 'leg-i',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      hostSurface: 'app',
      taskTitle: 'Legacy task follow-up',
    },
  ]);

  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((g) => g.key),
    ['leg-p', 'conv:conv-B', 'conv:conv-A'],
  );
  assert.deepEqual(
    groups.map((g) => g.isSessionGroup),
    [false, true, true],
  );
  assert.deepEqual(
    groups.map((g) => g.index),
    [3, 2, 1],
  );
  assert.equal(groups[0].totalRuns, 2);
});

test('groupRunsIntoSessions anchors sessionTitle and taskTitle earliest-first while workspaceNames stay newest-first', () => {
  const convId = 'conv-titles-1234';
  const groups = groupRunsIntoSessions([
    {
      id: 'old',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: '  First topic  ',
      taskTitle: 'Original task title',
      workspaceName: 'ws-old',
    },
    {
      id: 'mid',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      sessionTitle: 'Middle topic',
      taskTitle: 'Later task title',
      workspaceName: 'ws-middle',
    },
    {
      id: 'latest-no-title',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(20),
      completedAt: iso(21),
      sessionTitle: '   ',
      workspaceName: 'ws-middle',
    },
  ]);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.sessionTitle, 'First topic');
  assert.equal(g.taskTitle, 'Original task title');
  assert.equal(g.workspaceName, 'ws-middle');
  assert.deepEqual(g.workspaceNames, ['ws-middle', 'ws-old']);

  const latestTitleGroups = groupRunsIntoSessions([
    {
      id: 'a',
      conversationId: 'conv-latest-title',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: 'Earlier topic',
      taskTitle: 'Earlier task',
      workspaceName: 'ws-earlier',
    },
    {
      id: 'b',
      conversationId: 'conv-latest-title',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      sessionTitle: 'Latest topic',
      taskTitle: 'Latest task',
      workspaceName: 'ws-latest',
    },
  ]);
  assert.equal(latestTitleGroups[0].sessionTitle, 'Earlier topic');
  assert.equal(latestTitleGroups[0].taskTitle, 'Earlier task');
  assert.equal(latestTitleGroups[0].workspaceName, 'ws-latest');
  assert.deepEqual(latestTitleGroups[0].workspaceNames, ['ws-latest', 'ws-earlier']);

  const skipBlankLeading = groupRunsIntoSessions([
    {
      id: 'blank-first',
      conversationId: 'conv-skip-blank',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: '   ',
      taskTitle: '  ',
      workspaceName: 'ws-blank',
    },
    {
      id: 'second',
      conversationId: 'conv-skip-blank',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      sessionTitle: '  Stable topic  ',
      taskTitle: 'Stable task',
      workspaceName: 'ws-second',
    },
    {
      id: 'third',
      conversationId: 'conv-skip-blank',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      sessionTitle: 'Newer topic',
      taskTitle: 'Newer task',
      workspaceName: 'ws-second',
    },
  ]);
  assert.equal(skipBlankLeading[0].sessionTitle, 'Stable topic');
  assert.equal(skipBlankLeading[0].taskTitle, 'Stable task');
  assert.equal(skipBlankLeading[0].workspaceName, 'ws-second');
  assert.deepEqual(skipBlankLeading[0].workspaceNames, ['ws-second', 'ws-blank']);

  const legacyGroups = groupRunsIntoSessions([
    {
      id: 'legacy-only',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      taskTitle: 'Legacy title',
    },
  ]);
  assert.equal(legacyGroups[0].sessionTitle, '');
  assert.equal(legacyGroups[0].taskTitle, 'Legacy title');
  assert.equal(legacyGroups[0].workspaceName, '');
  assert.deepEqual(legacyGroups[0].workspaceNames, []);
});

test('groupRunsIntoTasks builds per-conversation task blocks newest-first with per-block aggregates', () => {
  const convId = 'conv-multi-blocks';
  const groups = groupRunsIntoSessions([
    {
      id: 'plan-1',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      sessionTitle: 'First topic',
      taskTitle: 'First task',
      workspaceName: 'ws-old',
      durationMs: 1000,
      usage: { prompt_tokens: 100, completion_tokens: 10 },
      changedFiles: [],
    },
    {
      id: 'impl-1',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      hostSurface: 'app',
      sessionTitle: 'First topic',
      taskTitle: 'First task',
      workspaceName: 'ws-new',
      durationMs: 2000,
      usage: { input_tokens: 200, output_tokens: 20 },
      changedFiles: ['src/first.js'],
    },
    {
      id: 'plan-2',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(60),
      completedAt: iso(61),
      hostSurface: 'cli',
      sessionTitle: 'Second topic',
      taskTitle: 'Second task',
      workspaceName: 'ws-cli',
      durationMs: 3000,
      usage: { input_tokens: 300, output_tokens: 30 },
      changedFiles: [],
    },
    {
      id: 'impl-2',
      conversationId: convId,
      stage: 'implement',
      status: 'failed',
      startedAt: iso(70),
      completedAt: iso(72),
      hostSurface: 'ide',
      sessionTitle: 'Second topic',
      taskTitle: 'Second task',
      workspaceName: 'ws-cli',
      durationMs: 4000,
      usage: { input_tokens: 400, output_tokens: 40 },
      changedFiles: ['src/second.js'],
    },
  ]);

  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.equal(group.totalRuns, 4);
  assert.equal(group.tasks.length, 2);

  const [second, first] = group.tasks;
  assert.equal(second.index, 2);
  assert.equal(first.index, 1);
  assert.equal(first.key, `conv:${convId}:task:plan-1`);
  assert.equal(second.key, `conv:${convId}:task:plan-2`);

  assert.equal(first.title, 'First topic');
  assert.equal(first.sessionTitle, 'First topic');
  assert.equal(first.taskTitle, 'First task');
  assert.equal(first.status, 'succeeded');
  assert.equal(first.startedAt, iso(0));
  assert.equal(first.latestAt, iso(6));
  assert.equal(first.totalDurationMs, 3000);
  assert.equal(first.totalInputTokens, 300);
  assert.equal(first.totalOutputTokens, 30);
  assert.equal(first.totalRuns, 2);
  assert.equal(first.planRuns.length, 1);
  assert.equal(first.implementRuns.length, 1);
  assert.deepEqual(first.hostSurfaces, ['app']);
  assert.equal(first.sampleFile, 'first.js');
  assert.equal(first.workspaceName, 'ws-new');
  assert.deepEqual(first.workspaceNames, ['ws-new', 'ws-old']);

  assert.equal(second.title, 'Second topic');
  assert.equal(second.sessionTitle, 'Second topic');
  assert.equal(second.taskTitle, 'Second task');
  assert.equal(second.status, 'failed');
  assert.equal(second.startedAt, iso(60));
  assert.equal(second.latestAt, iso(72));
  assert.equal(second.totalDurationMs, 7000);
  assert.equal(second.totalInputTokens, 700);
  assert.equal(second.totalOutputTokens, 70);
  assert.equal(second.totalRuns, 2);
  assert.equal(second.planRuns.length, 1);
  assert.equal(second.implementRuns.length, 1);
  assert.deepEqual(second.hostSurfaces, ['cli', 'ide']);
  assert.equal(second.sampleFile, 'second.js');
});

test('groupRunsIntoTasks attaches rework implement runs within 45 minutes to the current block', () => {
  const convId = 'conv-rework';
  const groups = groupRunsIntoSessions([
    {
      id: 'plan-rw',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: 'Rework topic',
      taskTitle: 'Rework task',
    },
    {
      id: 'impl-rw-1',
      conversationId: convId,
      stage: 'implement',
      status: 'failed',
      startedAt: iso(5),
      completedAt: iso(6),
    },
    {
      id: 'impl-rw-2',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(40),
      completedAt: iso(41),
    },
  ]);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.tasks.length, 1);
  const t = g.tasks[0];
  assert.equal(t.index, 1);
  assert.equal(t.key, `conv:${convId}:task:plan-rw`);
  assert.equal(t.implementRuns.length, 2);
  assert.deepEqual(
    t.implementRuns.map((r) => r.id),
    ['impl-rw-2', 'impl-rw-1'],
  );
  assert.equal(t.planRuns.length, 1);
  assert.equal(t.totalRuns, 3);
  assert.equal(t.status, 'succeeded');
  assert.equal(t.sessionTitle, 'Rework topic');
  assert.equal(t.taskTitle, 'Rework task');
});

test('groupRunsIntoTasks keeps matching explicit sessionTitle runs in the same block', () => {
  const convId = 'conv-same-session';
  const groups = groupRunsIntoSessions([
    {
      id: 'plan-a',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: 'Shared Topic',
    },
    {
      id: 'plan-b',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      sessionTitle: '  shared   topic ',
    },
    {
      id: 'impl-late',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(100),
      completedAt: iso(101),
      sessionTitle: 'shared topic',
    },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].tasks.length, 1);
  const t = groups[0].tasks[0];
  assert.equal(t.planRuns.length, 2);
  assert.equal(t.implementRuns.length, 1);
  assert.equal(t.totalRuns, 3);
  assert.equal(t.sessionTitle, 'Shared Topic');
  assert.equal(t.title, 'Shared Topic');
  assert.deepEqual(
    t.planRuns.map((r) => r.id),
    ['plan-b', 'plan-a'],
  );
});

test('groupRunsIntoTasks splits a new block when explicit sessionTitle differs even 1 minute later', () => {
  const convId = 'conv-diff-session';
  const groups = groupRunsIntoSessions([
    {
      id: 'plan-old',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: 'Alpha',
    },
    {
      id: 'impl-new',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(1),
      completedAt: iso(2),
      sessionTitle: 'Beta',
    },
    {
      id: 'plan-new',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(2),
      completedAt: iso(3),
      sessionTitle: 'Beta',
    },
  ]);
  assert.equal(groups.length, 1);
  const tasks = groups[0].tasks;
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((t) => t.index),
    [2, 1],
  );
  assert.equal(tasks[0].sessionTitle, 'Beta');
  assert.equal(tasks[0].key, `conv:${convId}:task:impl-new`);
  assert.equal(tasks[0].planRuns.length, 1);
  assert.equal(tasks[0].implementRuns.length, 1);
  assert.equal(tasks[0].totalRuns, 2);
  assert.equal(tasks[1].sessionTitle, 'Alpha');
  assert.equal(tasks[1].key, `conv:${convId}:task:plan-old`);
  assert.equal(tasks[1].planRuns.length, 1);
  assert.equal(tasks[1].implementRuns.length, 0);
});

test('groupRunsIntoTasks splits late implement runs unless at the boundary or titles match', () => {
  const split = groupRunsIntoSessions([
    {
      id: 'p-split',
      conversationId: 'conv-gap-split',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      taskTitle: 'Task A',
    },
    {
      id: 'i-split',
      conversationId: 'conv-gap-split',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(46),
      completedAt: iso(47),
      taskTitle: 'Different task',
    },
  ]);
  assert.equal(split.length, 1);
  assert.equal(split[0].tasks.length, 2);
  assert.deepEqual(
    split[0].tasks.map((t) => t.index),
    [2, 1],
  );
  assert.equal(split[0].tasks[0].key, 'conv:conv-gap-split:task:i-split');
  assert.equal(split[0].tasks[0].planRuns.length, 0);
  assert.equal(split[0].tasks[0].implementRuns.length, 1);
  assert.equal(split[0].tasks[1].planRuns.length, 1);
  assert.equal(split[0].tasks[1].implementRuns.length, 0);

  const boundary = groupRunsIntoSessions([
    {
      id: 'p-bound',
      conversationId: 'conv-gap-boundary',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      taskTitle: 'Task B',
    },
    {
      id: 'i-bound',
      conversationId: 'conv-gap-boundary',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(45),
      completedAt: iso(46),
      taskTitle: 'Other task',
    },
  ]);
  assert.equal(boundary[0].tasks.length, 1);
  assert.equal(boundary[0].tasks[0].totalRuns, 2);

  const titleMatch = groupRunsIntoSessions([
    {
      id: 'p-title',
      conversationId: 'conv-gap-title',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      taskTitle: 'Same Task',
    },
    {
      id: 'i-title',
      conversationId: 'conv-gap-title',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(120),
      completedAt: iso(121),
      taskTitle: '  same   task ',
    },
  ]);
  assert.equal(titleMatch[0].tasks.length, 1);
  assert.equal(titleMatch[0].tasks[0].totalRuns, 2);
  assert.equal(titleMatch[0].tasks[0].taskTitle, 'Same Task');
});

test('groupRunsIntoTasks exposes a valid 1-element tasks list for legacy runs without conversationId', () => {
  const groups = groupRunsIntoSessions([
    {
      id: 'legacy-plan',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Legacy task',
      durationMs: 500,
    },
    {
      id: 'legacy-impl',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      hostSurface: 'app',
      taskTitle: 'Legacy task',
      durationMs: 700,
      changedFiles: ['src/legacy.js'],
    },
  ]);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.isSessionGroup, false);
  assert.equal(g.conversationId, '');
  assert.ok(Array.isArray(g.tasks));
  assert.equal(g.tasks.length, 1);
  const t = g.tasks[0];
  assert.equal(t.index, 1);
  assert.equal(t.key, 'legacy-plan:task:legacy-plan');
  assert.equal(t.title, 'Legacy task');
  assert.equal(t.taskTitle, 'Legacy task');
  assert.equal(t.sessionTitle, '');
  assert.equal(t.totalRuns, 2);
  assert.equal(t.planRuns.length, 1);
  assert.equal(t.implementRuns.length, 1);
  assert.equal(t.totalDurationMs, 1200);
  assert.equal(t.sampleFile, 'legacy.js');
});

test('sanitizeConversationId strips whitespace/control chars, redacts secrets, and caps length at 128', () => {
  assert.equal(sanitizeConversationId(null), '');
  assert.equal(sanitizeConversationId(undefined), '');
  assert.equal(sanitizeConversationId(42), '');
  assert.equal(sanitizeConversationId('   \n\t  '), '');
  assert.equal(sanitizeConversationId('conv-\x00abc\n\t123\x7f'), 'conv-abc123');
  assert.equal(sanitizeConversationId('conv-CaseSensitive-XYZ'), 'conv-CaseSensitive-XYZ');
  assert.equal(
    sanitizeConversationId('id-my-super-secret-token-value', ['my-super-secret-token-value']),
    'id-[redacted]',
  );
  assert.equal(sanitizeConversationId('sk-abcdefghijklmnop'), 'sk-[redacted]');
  const longId = 'c'.repeat(200);
  assert.equal(sanitizeConversationId(longId).length, 128);
  assert.equal(sanitizeConversationId(longId), 'c'.repeat(128));
});

test('extractTaskTitle strips markdown markers, skips dividers, redacts secrets, and truncates', () => {
  assert.equal(extractTaskTitle(null), '');
  assert.equal(extractTaskTitle(undefined), '');
  assert.equal(extractTaskTitle('   \n\t  '), '');
  assert.equal(extractTaskTitle(123), '');

  assert.equal(extractTaskTitle('---\n===\n  ##   Ship   workbench  \nmore'), 'Ship workbench');
  assert.equal(extractTaskTitle('- [ ] Finish checkbox task'), 'Finish checkbox task');
  assert.equal(extractTaskTitle('- [x] Finish checked task'), 'Finish checked task');
  assert.equal(extractTaskTitle('1. Ordered dot task'), 'Ordered dot task');
  assert.equal(extractTaskTitle('2) Ordered paren task'), 'Ordered paren task');
  assert.equal(extractTaskTitle('> Quoted task'), 'Quoted task');
  assert.equal(extractTaskTitle('* Star task'), 'Star task');
  assert.equal(extractTaskTitle('+ Plus task'), 'Plus task');

  assert.equal(
    extractTaskTitle('Fix super-secret-value-123 leak', ['super-secret-value-123']),
    'Fix [redacted] leak',
  );
  assert.equal(extractTaskTitle('Fix sk-abcdefghijklmnop leak'), 'Fix sk-[redacted] leak');

  const long = 'A'.repeat(100);
  const truncated = extractTaskTitle(long, [], 72);
  assert.equal(truncated.length, 72);
  assert.equal(truncated.endsWith('…'), true);
  assert.equal(truncated, `${'A'.repeat(71)}…`);
  const shortCap = extractTaskTitle('abcdefghij', [], 5);
  assert.equal(shortCap, 'abcd…');
});

test('extractWorkspaceName extracts the final segment with redaction, control stripping, and 64-char cap', () => {
  assert.equal(extractWorkspaceName(null), '');
  assert.equal(extractWorkspaceName(undefined), '');
  assert.equal(extractWorkspaceName(42), '');
  assert.equal(extractWorkspaceName('   \n\t  '), '');

  assert.equal(extractWorkspaceName('/Users/alice/projects/Model_Scheduler'), 'Model_Scheduler');
  assert.equal(extractWorkspaceName('/Users/alice/projects/Model_Scheduler/'), 'Model_Scheduler');
  assert.equal(extractWorkspaceName('C:\\Users\\alice\\projects\\Model_Scheduler\\'), 'Model_Scheduler');
  assert.equal(extractWorkspaceName('C:Model_Scheduler'), 'Model_Scheduler');
  assert.equal(extractWorkspaceName('D:/work/trailing///'), 'trailing');
  assert.equal(extractWorkspaceName('relative/project'), 'project');

  assert.equal(extractWorkspaceName('/'), '');
  assert.equal(extractWorkspaceName('////'), '');
  assert.equal(extractWorkspaceName('C:'), '');
  assert.equal(extractWorkspaceName('C:\\'), '');
  assert.equal(extractWorkspaceName('/home/alice/.'), '');
  assert.equal(extractWorkspaceName('/home/alice/..'), '');
  assert.equal(extractWorkspaceName('/home/alice/../'), '');

  assert.equal(
    extractWorkspaceName('/home/alice/secret-my-token-value', ['secret-my-token-value']),
    '[redacted]',
  );
  assert.equal(
    extractWorkspaceName('/home/alice/work-secret-xyz-2', ['secret-xyz-2']),
    'work-[redacted]',
  );
  assert.equal(extractWorkspaceName('/home/alice/my-secret-project/sk-abcdefghijklmnop'), 'sk-[redacted]');
  assert.equal(extractWorkspaceName('/home/alice/foo\x00bar\x7fbaz'), 'foobarbaz');
  assert.equal(extractWorkspaceName('/home/alice/  spaced   folder  '), 'spaced folder');

  const long = `/tmp/${'W'.repeat(100)}`;
  const capped = extractWorkspaceName(long);
  assert.equal(capped.length, 64);
  assert.equal(capped, 'W'.repeat(64));
  assert.equal(extractWorkspaceName('/tmp/abcdefghij', [], 5), 'abcde');

  for (const sample of ['/a/b/c', 'C:\\x\\y', '/tmp/sk-abcdefghijklmnop', '/tmp/../', 'C:\\']) {
    assert.equal(/[\\/]/u.test(extractWorkspaceName(sample)), false, `unexpected slash in ${sample}`);
  }
});

test('ModelRouter.execute persists a redacted taskTitle and omits it when absent', async () => {
  const prevDepth = process.env.MODEL_SCHEDULER_DEPTH;
  delete process.env.MODEL_SCHEDULER_DEPTH;
  const dir = await mkdtemp(join(tmpdir(), 'ms-run-groups-test-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.addProvider({ templateId: 'openai', name: 'OpenAI' });
    await store.updateRouting({
      plan: [
        { id: 's1', providerId: 'openai', model: 'gpt-6.3-astra', label: 'OpenAI', enabled: true, quotaGroup: '' },
      ],
      implement: [],
    });
    await store.addKey('openai', { label: 'K1', secret: 'sk-title-secret-1234567890' });

    const fakeCliManager = {
      async resolveExecutable(cli) {
        return { installed: true, executable: `/fake/${cli}` };
      },
    };
    const router = new ModelRouter({
      store,
      cliManager: fakeCliManager,
      customRunners: {
        codex: async () => ({
          ok: true,
          output: 'done',
          durationMs: 10,
          exitCode: 0,
          stderr: '',
          stdout: '',
          usage: { input_tokens: 5, output_tokens: 2 },
        }),
        agy: async () => ({ ok: true, output: '', durationMs: 1, exitCode: 0, stderr: '', stdout: '' }),
        opencode: async () => ({ ok: true, output: '', durationMs: 1, exitCode: 0, stderr: '', stdout: '' }),
        dsh: async () => ({ ok: true, output: '', durationMs: 1, exitCode: 0, stderr: '', stdout: '' }),
        claude: async () => ({ ok: true, output: '', durationMs: 1, exitCode: 0, stderr: '', stdout: '' }),
      },
    });

    const titleRes = await router.execute({
      stage: 'plan',
      prompt: 'plan prompt',
      taskTitle: '# Ship workbench with sk-title-secret-1234567890',
      conversationId: '  conv-1234\n-abcd  ',
      sessionTitle: '## Polish runs trace sk-title-secret-1234567890\nsecond line',
      workspacePath: '/home/tester/sk-title-secret-1234567890',
    });
    assert.equal(titleRes.ok, true);
    const titledRun = store.getRuns().find((r) => r.id === titleRes.runId);
    assert.ok(titledRun);
    assert.equal(titledRun.taskTitle, 'Ship workbench with [redacted]');
    assert.equal(titledRun.conversationId, 'conv-1234-abcd');
    assert.equal(titledRun.sessionTitle, 'Polish runs trace [redacted]');
    assert.equal(titledRun.workspaceName, '[redacted]');
    assert.equal(Object.hasOwn(titledRun, 'workspacePath'), false);

    const namedWorkspaceRes = await router.execute({
      stage: 'plan',
      prompt: 'plan prompt',
      workspacePath: 'C:\\Users\\tester\\Model_Scheduler\\',
      sessionTitle: 'Readable session title',
    });
    assert.equal(namedWorkspaceRes.ok, true);
    const namedWorkspaceRun = store.getRuns().find((r) => r.id === namedWorkspaceRes.runId);
    assert.ok(namedWorkspaceRun);
    assert.equal(namedWorkspaceRun.sessionTitle, 'Readable session title');
    assert.equal(namedWorkspaceRun.workspaceName, 'Model_Scheduler');
    assert.equal(Object.hasOwn(namedWorkspaceRun, 'workspacePath'), false);

    const untitledRes = await router.execute({ stage: 'plan', prompt: 'plan prompt' });
    assert.equal(untitledRes.ok, true);
    const untitledRun = store.getRuns().find((r) => r.id === untitledRes.runId);
    assert.ok(untitledRun);
    assert.equal(Object.hasOwn(untitledRun, 'taskTitle'), false);
    assert.equal(Object.hasOwn(untitledRun, 'conversationId'), false);
    assert.equal(Object.hasOwn(untitledRun, 'sessionTitle'), false);
    assert.equal(Object.hasOwn(untitledRun, 'workspaceName'), false);
  } finally {
    if (prevDepth === undefined) delete process.env.MODEL_SCHEDULER_DEPTH;
    else process.env.MODEL_SCHEDULER_DEPTH = prevDepth;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Runs workbench enforces fixed heights and overlay-aware draggable scrollbar rails', async () => {
  const [css, appJs] = await Promise.all([
    readUiStylesSource(),
    readUiAppSource(),
  ]);

  // Fixed workbench height, wider left column, and shell containers
  const workbenchBlock = css.match(/\.runs-workbench\s*\{[^}]*\}/)?.[0] || '';
  assert.match(workbenchBlock, /grid-template-columns:\s*minmax\(225px,\s*275px\)\s+minmax\(0,\s*1fr\);/);
  assert.match(workbenchBlock, /height:\s*360px;/);
  assert.match(workbenchBlock, /min-height:\s*0;/);

  assert.match(css, /\.runs-list-shell,\s*(?:\.ms-root\s+)?\.runs-detail-shell\s*\{[^}]*position:\s*relative;[^}]*display:\s*flex;[^}]*height:\s*100%;/s);
  assert.match(css, /\.runs-list-shell\s*\{\s*gap:\s*4px;\s*\}/);
  assert.match(css, /\.runs-detail-shell\s*\{[^}]*border:\s*(?:1px|var\(--hairline\)) solid var\(--border-1\);[^}]*overflow:\s*hidden;/s);

  // Scrollers: standard thin scrollbar + host-mode modifiers
  const scrollerBlock = css.match(/\.runs-task-list,\s*(?:\.ms-root\s+)?\.runs-task-detail\s*\{[^}]*\}/)?.[0] || '';
  assert.match(scrollerBlock, /flex:\s*1;/);
  assert.match(scrollerBlock, /height:\s*100%;/);
  assert.match(scrollerBlock, /overflow-y:\s*auto;/);
  assert.match(scrollerBlock, /scrollbar-gutter:\s*stable;/);
  assert.match(scrollerBlock, /scrollbar-width:\s*thin;/);
  assert.match(scrollerBlock, /scrollbar-color:\s*var\(--scrollbar-thumb\)\s+var\(--scrollbar-track\);/);
  assert.doesNotMatch(scrollerBlock, /max-height:\s*460px/);

  assert.match(css, /\.runs-task-list\.runs-classic-scroll,\s*(?:\.ms-root\s+)?\.runs-task-detail\.runs-classic-scroll\s*\{\s*overflow-y:\s*scroll;\s*\}/);
  assert.match(css, /\.runs-task-list\.runs-overlay-scroll,\s*(?:\.ms-root\s+)?\.runs-task-detail\.runs-overlay-scroll\s*\{[^}]*scrollbar-width:\s*none;[^}]*scrollbar-gutter:\s*auto;/s);

  // Multi-line session cards: no fixed 62px height lock, wrapped titles/meta, full conv ID
  const tabBlock = css.match(/\.runs-task-tab\s*\{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(tabBlock, /62px/);
  assert.doesNotMatch(tabBlock, /height:\s*62px;/);
  assert.doesNotMatch(tabBlock, /min-height:\s*62px;/);
  assert.doesNotMatch(tabBlock, /max-height:\s*62px;/);
  assert.doesNotMatch(tabBlock, /justify-content:\s*center;/);
  assert.doesNotMatch(tabBlock, /overflow:\s*hidden;/);
  assert.match(tabBlock, /box-sizing:\s*border-box;/);
  assert.match(tabBlock, /padding:\s*8px 10px;/);
  assert.match(tabBlock, /gap:\s*4px;/);
  assert.match(tabBlock, /flex-shrink:\s*0;/);

  const mainBlock = css.match(/\.runs-task-tab-main\s*\{[^}]*\}/)?.[0] || '';
  assert.match(mainBlock, /align-items:\s*flex-start;/);
  assert.match(css, /\.runs-task-tab-main\s+\.runs-status-dot\s*\{[^}]*margin-top:\s*4px;/s);

  const titleBlock = css.match(/\.runs-task-title\s*\{[^}]*\}/)?.[0] || '';
  assert.match(titleBlock, /display:\s*-webkit-box;/);
  assert.match(titleBlock, /-webkit-box-orient:\s*vertical;/);
  assert.match(titleBlock, /-webkit-line-clamp:\s*2;/);
  assert.match(titleBlock, /overflow:\s*hidden;/);
  assert.match(titleBlock, /line-height:\s*1\.35;/);
  assert.match(titleBlock, /overflow-wrap:\s*anywhere;/);
  assert.doesNotMatch(css, /\.runs-task-title\.mono/);

  const convIdBlock = css.match(/\.runs-task-conv-id\s*\{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(convIdBlock, /display:\s*block;/);
  assert.doesNotMatch(convIdBlock, /padding-left:\s*14px;/);
  assert.match(convIdBlock, /min-width:\s*0;/);
  assert.match(convIdBlock, /font-family:\s*var\(--mono\);/);
  assert.match(convIdBlock, /font-size:\s*12px;/);
  assert.match(convIdBlock, /font-weight:\s*600;/);
  assert.match(convIdBlock, /line-height:\s*1\.35;/);
  assert.match(convIdBlock, /color:\s*var\(--fg-1\);/);
  assert.match(convIdBlock, /overflow-wrap:\s*anywhere;/);
  assert.match(convIdBlock, /word-break:\s*break-all;/);

  const metaBlock = css.match(/\.runs-task-tab-meta\s*\{[^}]*\}/)?.[0] || '';
  assert.match(metaBlock, /flex-wrap:\s*wrap;/);
  assert.doesNotMatch(metaBlock, /flex-wrap:\s*nowrap;/);
  assert.doesNotMatch(metaBlock, /overflow:\s*hidden;/);
  assert.doesNotMatch(metaBlock, /white-space:\s*nowrap;/);
  assert.match(metaBlock, /min-width:\s*0;/);
  assert.match(css, /\.runs-task-tab-meta\s+\.badge\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(css, /\.runs-ws-badge\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.runs-task-dur\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(css, /\.runs-task-time\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);

  // Detail header title row, workspace badges, and click-to-copy conversation ID pill
  assert.match(css, /\.runs-detail-title-row\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*6px;[^}]*min-width:\s*0;/s);
  const convRowBlock = css.match(/\.runs-conv-row\s*\{[^}]*\}/)?.[0] || '';
  assert.match(convRowBlock, /display:\s*flex;/);
  assert.match(convRowBlock, /align-items:\s*center;/);
  assert.match(convRowBlock, /flex-wrap:\s*wrap;/);
  assert.match(convRowBlock, /min-width:\s*0;/);
  const convLabelBlock = css.match(/\.runs-conv-label\s*\{[^}]*\}/)?.[0] || '';
  assert.match(convLabelBlock, /font-size:\s*11\.5px;/);
  assert.match(convLabelBlock, /flex-shrink:\s*0;/);
  assert.match(convLabelBlock, /white-space:\s*nowrap;/);
  const copyBtnBlock = css.match(/\.runs-conv-copy-btn\s*\{[^}]*\}/)?.[0] || '';
  assert.match(copyBtnBlock, /display:\s*inline-flex;/);
  assert.match(copyBtnBlock, /align-items:\s*center;/);
  assert.match(copyBtnBlock, /gap:\s*8px;/);
  assert.match(copyBtnBlock, /max-width:\s*100%;/);
  assert.match(copyBtnBlock, /min-width:\s*0;/);
  assert.match(copyBtnBlock, /border:\s*(?:1px|var\(--hairline\)) solid var\(--border-1\);/);
  assert.match(copyBtnBlock, /background:\s*var\(--bg-2\);/);
  assert.match(copyBtnBlock, /text-align:\s*left;/);
  assert.match(copyBtnBlock, /cursor:\s*pointer;/);
  assert.match(css, /\.runs-conv-copy-btn:hover\s*\{[^}]*border-color:\s*var\(--accent-ring,\s*var\(--accent\)\);[^}]*background:\s*var\(--accent-bg\);/s);
  assert.match(css, /\.runs-conv-copy-btn:focus-visible\s*\{[^}]*outline:/s);
  const copyIdBlock = css.match(/\.runs-conv-copy-id\s*\{[^}]*\}/)?.[0] || '';
  assert.match(copyIdBlock, /font-family:\s*var\(--mono\);/);
  assert.match(copyIdBlock, /font-size:\s*11\.5px;/);
  assert.match(copyIdBlock, /overflow-wrap:\s*anywhere;/);
  assert.match(copyIdBlock, /word-break:\s*break-all;/);
  const copyHintBlock = css.match(/\.runs-conv-copy-hint\s*\{[^}]*\}/)?.[0] || '';
  assert.match(copyHintBlock, /font-size:\s*10\.5px;/);
  assert.match(copyHintBlock, /opacity:\s*0\.8;/);
  assert.match(copyHintBlock, /flex-shrink:\s*0;/);
  assert.doesNotMatch(css, /\.runs-detail-title\s+code\s*\{/);
  assert.match(css, /\.runs-card-task\s*\{[^}]*margin-top:\s*4px;[^}]*font-size:\s*11\.5px;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);

  // Per-conversation task blocks styling
  const taskBlocksBlock = css.match(/\.runs-task-blocks\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlocksBlock, /display:\s*flex;/);
  assert.match(taskBlocksBlock, /flex-direction:\s*column;/);
  assert.match(taskBlocksBlock, /gap:\s*10px;/);
  assert.match(taskBlocksBlock, /min-width:\s*0;/);
  const taskBlock = css.match(/\.runs-task-block\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlock, /display:\s*flex;/);
  assert.match(taskBlock, /flex-direction:\s*column;/);
  assert.match(taskBlock, /gap:\s*10px;/);
  assert.match(taskBlock, /padding:\s*10px 12px;/);
  assert.match(taskBlock, /border:\s*(?:1px|var\(--hairline\)) solid var\(--border-1\);/);
  assert.match(taskBlock, /border-radius:\s*var\(--radius-sm\);/);
  assert.match(taskBlock, /background:\s*var\(--bg-2\);/);
  assert.match(taskBlock, /min-width:\s*0;/);
  const taskBlockHead = css.match(/\.runs-task-block-head\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlockHead, /display:\s*flex;/);
  assert.match(taskBlockHead, /flex-direction:\s*column;/);
  assert.match(taskBlockHead, /gap:\s*5px;/);
  assert.match(taskBlockHead, /padding-bottom:\s*8px;/);
  assert.match(taskBlockHead, /border-bottom:\s*(?:1px|var\(--hairline\)) solid var\(--border-1\);/);
  assert.match(taskBlockHead, /min-width:\s*0;/);
  const taskBlockTitle = css.match(/\.runs-task-block-title\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlockTitle, /font-size:\s*13px;/);
  assert.match(taskBlockTitle, /font-weight:\s*600;/);
  assert.match(taskBlockTitle, /line-height:\s*1\.35;/);
  assert.match(taskBlockTitle, /color:\s*var\(--fg-1\);/);
  assert.match(taskBlockTitle, /overflow-wrap:\s*anywhere;/);
  assert.match(taskBlockTitle, /word-break:\s*break-word;/);
  const taskBlockMeta = css.match(/\.runs-task-block-meta\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlockMeta, /display:\s*flex;/);
  assert.match(taskBlockMeta, /align-items:\s*center;/);
  assert.match(taskBlockMeta, /flex-wrap:\s*wrap;/);
  assert.match(taskBlockMeta, /gap:\s*6px;/);
  assert.match(taskBlockMeta, /min-width:\s*0;/);
  const taskBlockBody = css.match(/\.runs-task-block-body\s*\{[^}]*\}/)?.[0] || '';
  assert.match(taskBlockBody, /display:\s*flex;/);
  assert.match(taskBlockBody, /flex-direction:\s*column;/);
  assert.match(taskBlockBody, /gap:\s*10px;/);
  assert.match(taskBlockBody, /min-width:\s*0;/);

  // Detail card moved border/background to .runs-detail-shell
  const detailBlock = css.match(/\}\s*((?:\.ms-root\s+)?\.runs-task-detail\s*\{[^}]*\})/)?.[1] || '';
  assert.doesNotMatch(detailBlock, /\bborder:/);
  assert.doesNotMatch(detailBlock, /\bbackground:/);
  assert.match(detailBlock, /padding:\s*12px;/);

  // Custom vertical scrollbar rail & thumb before @supports, overlay ::-webkit-scrollbar hide after
  const railIdx = css.indexOf('.vscroll-rail {');
  const thumbIdx = css.indexOf('.vscroll-thumb {');
  const supportsIdx = css.indexOf('@supports not (scrollbar-color: auto)');
  const overlayHideIdx = css.indexOf('.runs-task-list.runs-overlay-scroll::-webkit-scrollbar');
  assert.ok(railIdx > 0 && thumbIdx > railIdx, 'expected .vscroll-rail and .vscroll-thumb rules');
  assert.ok(supportsIdx > thumbIdx, 'expected .vscroll-rail/.vscroll-thumb before @supports');
  assert.ok(overlayHideIdx > supportsIdx, 'expected overlay ::-webkit-scrollbar hide rule after @supports');

  // Task block rules placed after .runs-detail-meta and before .runs-stage-group / .vscroll-rail
  const detailMetaIdx = css.indexOf('.runs-detail-meta {');
  const taskBlocksIdx = css.indexOf('.runs-task-blocks {');
  const taskBlockIdx = css.indexOf('.runs-task-block {');
  const taskBlockHeadIdx = css.indexOf('.runs-task-block-head {');
  const taskBlockTitleIdx = css.indexOf('.runs-task-block-title {');
  const taskBlockMetaIdx = css.indexOf('.runs-task-block-meta {');
  const taskBlockBodyIdx = css.indexOf('.runs-task-block-body {');
  const stageGroupIdx = css.indexOf('.runs-stage-group {');
  assert.ok(detailMetaIdx > 0 && taskBlocksIdx > detailMetaIdx, 'expected .runs-task-blocks after .runs-detail-meta');
  assert.ok(taskBlockIdx > taskBlocksIdx, 'expected .runs-task-block after .runs-task-blocks');
  assert.ok(taskBlockHeadIdx > taskBlockIdx, 'expected .runs-task-block-head after .runs-task-block');
  assert.ok(taskBlockTitleIdx > taskBlockHeadIdx, 'expected .runs-task-block-title after .runs-task-block-head');
  assert.ok(taskBlockMetaIdx > taskBlockTitleIdx, 'expected .runs-task-block-meta after .runs-task-block-title');
  assert.ok(taskBlockBodyIdx > taskBlockMetaIdx, 'expected .runs-task-block-body after .runs-task-block-meta');
  assert.ok(stageGroupIdx > taskBlockBodyIdx, 'expected task block rules before .runs-stage-group');
  assert.ok(railIdx > taskBlockBodyIdx, 'expected task block rules before .vscroll-rail');

  assert.match(css, /\.vscroll-rail\[data-scrollable="false"\]/);
  assert.match(css, /\.vscroll-rail\.is-dragging\s+\.vscroll-thumb/);
  assert.match(css, /\.runs-list-shell\s*>\s*\.vscroll-rail\s*\{[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.runs-task-list\.runs-overlay-scroll::-webkit-scrollbar,\s*(?:\.ms-root\s+)?\.runs-task-detail\.runs-overlay-scroll::-webkit-scrollbar\s*\{[^}]*width:\s*0;[^}]*display:\s*none;/s);

  // Mobile media query rules
  const mediaStart = css.indexOf('@media (max-width: 680px)');
  assert.ok(mediaStart > overlayHideIdx);
  const mediaSlice = css.slice(mediaStart, mediaStart + 1200);
  assert.match(mediaSlice, /\.runs-workbench\s*\{[^}]*grid-template-columns:\s*1fr;[^}]*height:\s*auto;/s);
  assert.match(mediaSlice, /\.runs-list-shell\s*\{\s*height:\s*auto;\s*\}/);
  assert.match(mediaSlice, /\.runs-list-shell\s*>\s*\.vscroll-rail\s*\{\s*display:\s*none !important;\s*\}/);
  assert.match(mediaSlice, /\.runs-task-list\s*\{[^}]*height:\s*auto;/s);
  assert.match(mediaSlice, /\.runs-task-list\.runs-classic-scroll\s*\{\s*overflow-y:\s*hidden;\s*\}/);
  assert.match(mediaSlice, /\.runs-task-tab\s*\{[^}]*width:\s*auto;[^}]*min-width:\s*210px;[^}]*max-width:\s*260px;/s);
  assert.match(mediaSlice, /\.runs-detail-shell\s*\{\s*height:\s*340px;\s*\}/);
  assert.match(mediaSlice, /\.runs-task-detail\s*\{\s*height:\s*100%;\s*\}/);

  // app.js markup, accessibility attributes, and vscroll lifecycle hooks
  assert.match(appJs, /class="runs-list-shell"/);
  assert.match(appJs, /class="runs-detail-shell"/);
  assert.match(appJs, /data-vscroll-for="runs-task-list"/);
  assert.match(appJs, /data-vscroll-for="runs-task-detail"/);
  assert.match(appJs, /role="tablist"\s+aria-orientation="vertical"/);
  assert.match(appJs, /role="tab"/);
  assert.match(appJs, /role="tabpanel"/);
  assert.match(appJs, /data-scroll-id="runs-task-list"/);
  assert.match(appJs, /data-scroll-id="runs-task-detail"/);

  // Session identification markup: full title, workspace badge, full click-to-copy conv ID
  const renderRunTaskTabStart = appJs.indexOf('function renderRunTaskTab(');
  const renderRunTaskDetailStart = appJs.indexOf('function renderRunTaskDetail(');
  assert.ok(
    renderRunTaskTabStart > 0 && renderRunTaskDetailStart > renderRunTaskTabStart,
    'expected renderRunTaskTab before renderRunTaskDetail',
  );
  const renderRunTaskTabJs = appJs.slice(renderRunTaskTabStart, renderRunTaskDetailStart);
  assert.match(renderRunTaskTabJs, /data-conv-id="\$\{esc\(group\.conversationId \|\| ''\)\}"/);
  const mainStart = renderRunTaskTabJs.indexOf('<span class="runs-task-tab-main">');
  const metaStart = renderRunTaskTabJs.indexOf('<span class="runs-task-tab-meta">');
  assert.ok(mainStart >= 0 && metaStart > mainStart, 'expected main and meta spans in task tab');
  const mainHtml = renderRunTaskTabJs.slice(mainStart, metaStart);
  assert.match(
    mainHtml,
    /<span class="runs-status-dot runs-status-\$\{dotClass\}" aria-hidden="true"><\/span>\s*\$\{group\.conversationId\s*\?\s*`<span class="runs-task-conv-id mono" title="\$\{esc\(tr\('runsCopyConvIdHint'\)\)\}">\$\{esc\(group\.conversationId\)\}<\/span>`/s,
  );
  assert.match(
    mainHtml,
    /:\s*`<span class="runs-task-title" title="\$\{esc\(title\)\}">\$\{esc\(title\)\}<\/span>`\}/s,
  );
  assert.doesNotMatch(renderRunTaskTabJs, /convIdHtml/);
  const betweenMainAndMeta = renderRunTaskTabJs.slice(
    renderRunTaskTabJs.lastIndexOf('</span>', metaStart) + '</span>'.length,
    metaStart,
  );
  assert.doesNotMatch(betweenMainAndMeta, /runs-task-conv-id|runs-task-title/);
  assert.match(appJs, /class="badge badge-muted runs-ws-badge" title="\$\{esc\(group\.workspaceName\)\}">\$\{esc\(group\.workspaceName\)\}<\/span>/);
  assert.match(appJs, /class="runs-detail-title-row"/);
  assert.match(appJs, /class="runs-detail-title">\$\{esc\(title\)\}<\/div>/);
  assert.match(appJs, /class="runs-conv-row"><span class="runs-conv-label muted">\$\{esc\(tr\('runsConvIdLabel'\)\)\}<\/span><button type="button" class="runs-conv-copy-btn" data-copy-conv-id="\$\{esc\(group\.conversationId\)\}" title="\$\{esc\(tr\('runsCopyConvIdHint'\)\)\}" aria-label="\$\{esc\(tr\('runsCopyConvIdHint'\)\)\}"><code class="runs-conv-copy-id">\$\{esc\(group\.conversationId\)\}<\/code><span class="runs-conv-copy-hint" aria-hidden="true">\$\{esc\(tr\('copy'\)\)\}<\/span><\/button><\/div>/);
  assert.doesNotMatch(appJs, /formatConversationIdShort/);
  assert.match(appJs, /function resolveRunTaskTitle\(group\)\s*\{[^}]*group\?\.sessionTitle[^}]*group\?\.taskTitle[^}]*runsTaskFallbackWithFile/s);

  // Per-conversation task blocks markup and blockTitle deduplication
  assert.match(appJs, /function renderRunCard\(r,\s*\{\s*blockTitle = ''\s*\}\s*=\s*\{\}\)\s*\{/);
  assert.match(appJs, /const normTaskTitle = String\(r\.taskTitle \?\? ''\)\.trim\(\)\.replace\(\/\\s\+\/gu,\s*' '\)\.toLowerCase\(\);/);
  assert.match(appJs, /const normBlockTitle = String\(blockTitle \?\? ''\)\.trim\(\)\.replace\(\/\\s\+\/gu,\s*' '\)\.toLowerCase\(\);/);
  assert.match(appJs, /const showTaskTitle = normTaskTitle !== '' && normTaskTitle !== normBlockTitle;/);
  assert.match(appJs, /const tasks = Array\.isArray\(group\.tasks\) && group\.tasks\.length > 0 \? group\.tasks : \[group\];/);
  assert.match(appJs, /class="runs-task-blocks"/);
  assert.match(appJs, /class="runs-task-block" data-subtask-key="\$\{esc\(task\.key \|\| ''\)\}"/);
  assert.match(appJs, /class="runs-task-block-head"/);
  assert.match(appJs, /const blockTitle = String\(task\.title \?\? ''\)\.trim\(\) \|\| resolveRunTaskTitle\(task\);/);
  assert.match(appJs, /class="runs-task-block-title">\$\{esc\(blockTitle\)\}<\/div>/);
  assert.match(appJs, /class="runs-task-block-meta"/);
  assert.match(appJs, /class="runs-task-block-body"/);
  assert.match(appJs, /renderRunCard\(r, \{ blockTitle \}\)/);
  assert.match(appJs, /renderRunStatusBadge\(task\.status\)/);
  assert.match(appJs, /tr\('runsCombinedTokens', \{ input: task\.totalInputTokens, output: task\.totalOutputTokens \}\)/);

  // Clipboard helper with execCommand fallback and click-to-copy handlers
  assert.match(appJs, /async function copyTextToClipboard\(text\)/);
  assert.match(appJs, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(appJs, /document\.createElement\('textarea'\)/);
  assert.match(appJs, /setAttribute\('readonly', ''\)/);
  assert.match(appJs, /position:\s*fixed;\s*left:\s*-9999px;\s*opacity:\s*0;/);
  assert.match(appJs, /const prevActive = document\.activeElement;/);
  assert.match(appJs, /focus\(\{\s*preventScroll:\s*true\s*\}\)/);
  assert.match(appJs, /ta\.select\(\);/);
  assert.match(appJs, /setSelectionRange\(0,\s*text\.length\)/);
  assert.match(appJs, /document\.execCommand\('copy'\)/);
  assert.match(appJs, /finally\s*\{[\s\S]*?ta\.remove\(\);[\s\S]*?prevActive/);
  assert.match(appJs, /async function copyConversationId\(convId\)/);
  assert.match(appJs, /const id = String\(convId \?\? ''\)\.trim\(\);\s*if \(!id\) return;\s*const ok = await copyTextToClipboard\(id\);/s);
  assert.match(appJs, /showToast\(tr\('toastConvIdCopied'\)\)/);
  assert.match(appJs, /showToast\(tr\('actionFailed'\)\)/);
  assert.match(
    appJs,
    /tab\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*const taskKey = tab\.dataset\.taskKey \|\| '';\s*const convId = tab\.dataset\.convId \|\| '';\s*activateRunTask\(taskKey,\s*\{\s*focus:\s*true\s*\}\);\s*if \(convId\) void copyConversationId\(convId\);\s*\}\);/s,
  );
  const keydownStart = appJs.indexOf("tab.addEventListener('keydown'");
  const copyBindingStart = appJs.indexOf("panelRoot.querySelectorAll('[data-copy-conv-id]')", keydownStart);
  assert.ok(keydownStart > 0 && copyBindingStart > keydownStart, 'expected keydown handler before copy button binding');
  const keydownBlock = appJs.slice(keydownStart, copyBindingStart);
  assert.doesNotMatch(keydownBlock, /copyConversationId/);
  assert.match(keydownBlock, /activateRunTask\(tabs\[nextIndex\]\?\.dataset\.taskKey \|\| '',\s*\{\s*focus:\s*true\s*\}\);/);
  assert.match(
    appJs,
    /panelRoot\.querySelectorAll\('\[data-copy-conv-id\]'\)\.forEach\(\(btn\)\s*=>\s*\{\s*btn\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*void copyConversationId\(btn\.dataset\.copyConvId \|\| ''\);\s*\}\);\s*\}\);/s,
  );

  for (const hook of [
    'usesOverlayScrollbars',
    'bindCustomVScrollbars',
    'cleanupCustomVScrollbars',
    'setPointerCapture',
    'ResizeObserver',
    'AbortController',
    'runs-overlay-scroll',
    'runs-classic-scroll',
  ]) {
    assert.ok(appJs.includes(hook), `expected app.js to include ${hook}`);
  }
  assert.match(appJs, /addEventListener\('toggle',\s*scheduleSync,\s*\{\s*capture:\s*true,\s*signal\s*\}\)/);
  assert.match(appJs, /detail\.scrollTop\s*=\s*0;\s*detail\.dispatchEvent\(new Event\('scroll'\)\);/s);
  assert.match(appJs, /cleanupCustomVScrollbars\(\);\s*panelRoot\.innerHTML = nextHtml;/s);
  assert.match(appJs, /bindPanelEvents\(\);\s*bindCustomVScrollbars\(panelRoot\);/s);
  assert.match(appJs, /(?:window\.addEventListener|addWindowListener)\(['"]pagehide['"],\s*cleanupPageResources\)/);
  assert.match(appJs, /(?:window\.addEventListener|addWindowListener)\(['"]beforeunload['"],\s*cleanupPageResources\)/);
});

test('groupRunsIntoTasks tracks normalized unique pluginVersions and latestPluginVersion per session and task block', () => {
  const convId = 'conv-plugin-versions';
  const groups = groupRunsIntoSessions([
    // Deliberately out of chronological order to prove chronological ordering ignores input order.
    {
      id: 'second-impl',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(65),
      completedAt: iso(66),
      sessionTitle: 'Second topic',
      pluginVersion: 'v1.2.1',
    },
    {
      id: 'first-plan',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      sessionTitle: 'First topic',
      pluginVersion: ' V1.0.0 ',
    },
    {
      id: 'second-plan',
      conversationId: convId,
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(60),
      completedAt: iso(61),
      sessionTitle: 'Second topic',
      pluginVersion: 'v1.2.0',
    },
    {
      id: 'first-impl-1',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      sessionTitle: 'First topic',
      pluginVersion: '1.1.0',
    },
    {
      id: 'first-impl-2',
      conversationId: convId,
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      sessionTitle: 'First topic',
      pluginVersion: 'V1.1.0',
    },
  ]);

  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.deepEqual(group.pluginVersions, ['1.0.0', '1.1.0', '1.2.0', '1.2.1']);
  assert.equal(group.latestPluginVersion, '1.2.1');

  assert.equal(group.tasks.length, 2);
  const [secondTask, firstTask] = group.tasks;
  assert.equal(firstTask.sessionTitle, 'First topic');
  assert.deepEqual(firstTask.pluginVersions, ['1.0.0', '1.1.0']);
  assert.equal(firstTask.latestPluginVersion, '1.1.0');
  assert.equal(secondTask.sessionTitle, 'Second topic');
  assert.deepEqual(secondTask.pluginVersions, ['1.2.0', '1.2.1']);
  assert.equal(secondTask.latestPluginVersion, '1.2.1');

  const capped = groupRunsIntoSessions([
    {
      id: 'capped-version',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      pluginVersion: `v${'9'.repeat(40)}`,
    },
  ]);
  assert.deepEqual(capped[0].pluginVersions, ['9'.repeat(32)]);
  assert.equal(capped[0].latestPluginVersion, '9'.repeat(32));
  assert.deepEqual(capped[0].tasks[0].pluginVersions, ['9'.repeat(32)]);
  assert.equal(capped[0].tasks[0].latestPluginVersion, '9'.repeat(32));
});

test('groupRunsIntoTasks handles legacy and mixed runs with missing or invalid pluginVersion values', () => {
  const legacyGroups = groupRunsIntoSessions([
    {
      id: 'legacy-plan',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'app',
      taskTitle: 'Legacy mixed',
    },
    {
      id: 'legacy-impl-1',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      hostSurface: 'app',
      taskTitle: 'Legacy mixed',
      pluginVersion: 'v1.2.0',
    },
    {
      id: 'legacy-impl-2',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      hostSurface: 'app',
      taskTitle: 'Legacy mixed',
      pluginVersion: 123,
    },
  ]);
  assert.equal(legacyGroups.length, 1);
  const legacy = legacyGroups[0];
  assert.equal(legacy.isSessionGroup, false);
  assert.deepEqual(legacy.pluginVersions, ['1.2.0']);
  assert.equal(legacy.latestPluginVersion, '1.2.0');
  assert.equal(legacy.tasks.length, 1);
  assert.deepEqual(legacy.tasks[0].pluginVersions, ['1.2.0']);
  assert.equal(legacy.tasks[0].latestPluginVersion, '1.2.0');

  const noVersion = groupRunsIntoSessions([
    {
      id: 'old-no-version',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      hostSurface: 'cli',
      taskTitle: 'No version',
    },
  ]);
  assert.deepEqual(noVersion[0].pluginVersions, []);
  assert.equal(noVersion[0].latestPluginVersion, '');
  assert.deepEqual(noVersion[0].tasks[0].pluginVersions, []);
  assert.equal(noVersion[0].tasks[0].latestPluginVersion, '');

  const sessionMixed = groupRunsIntoSessions([
    {
      id: 'mixed-1',
      conversationId: 'conv-mixed-versions',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      pluginVersion: '',
    },
    {
      id: 'mixed-2',
      conversationId: 'conv-mixed-versions',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(5),
      completedAt: iso(6),
      pluginVersion: 'v1.3.0',
    },
    {
      id: 'mixed-3',
      conversationId: 'conv-mixed-versions',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(10),
      completedAt: iso(11),
      pluginVersion: 'v',
    },
  ]);
  assert.equal(sessionMixed.length, 1);
  assert.deepEqual(sessionMixed[0].pluginVersions, ['1.3.0']);
  assert.equal(sessionMixed[0].latestPluginVersion, '1.3.0');
  assert.deepEqual(sessionMixed[0].tasks[0].pluginVersions, ['1.3.0']);
  assert.equal(sessionMixed[0].tasks[0].latestPluginVersion, '1.3.0');
});

test('Runs UI exposes formatPluginVersionPill and renders version badges in session headers and run cards', async () => {
  const appJs = await readUiAppSource();

  const fnStart = appJs.indexOf('function formatPluginVersionPill(versions) {');
  assert.ok(fnStart >= 0, 'expected formatPluginVersionPill helper');
  let depth = 0;
  let started = false;
  let fnEnd = -1;
  for (let i = fnStart; i < appJs.length; i++) {
    const ch = appJs[i];
    if (ch === '{') {
      depth += 1;
      started = true;
    } else if (ch === '}') {
      depth -= 1;
      if (started && depth === 0) {
        fnEnd = i + 1;
        break;
      }
    }
  }
  assert.ok(fnEnd > fnStart, 'expected balanced formatPluginVersionPill body');
  const fnSource = appJs.slice(fnStart, fnEnd);
  const escForTest = (value) =>
    String(value ?? '')
      .replace(/&/gu, '&amp;')
      .replace(/</gu, '&lt;')
      .replace(/>/gu, '&gt;')
      .replace(/"/gu, '&quot;')
      .replace(/'/gu, '&#39;');
  const formatPluginVersionPill = new Function('esc', `${fnSource}; return formatPluginVersionPill;`)(escForTest);

  assert.equal(formatPluginVersionPill([]), '');
  assert.equal(formatPluginVersionPill(null), '');
  assert.equal(formatPluginVersionPill(['', '  ', 'v', 123]), '');
  assert.equal(
    formatPluginVersionPill(['v1.2.1', '1.2.1', '  V1.2.1  ']),
    '<span class="badge badge-muted mono" title="v1.2.1">v1.2.1</span>',
  );
  assert.equal(
    formatPluginVersionPill(['v1.0.0', '1.1.0']),
    '<span class="badge badge-muted mono" title="v1.0.0 → v1.1.0">v1.0.0 → v1.1.0</span>',
  );
  assert.equal(
    formatPluginVersionPill(['v1.0.0', 'v1.1.0', '1.2.0', 'v1.1.0']),
    '<span class="badge badge-muted mono" title="v1.0.0 → v1.1.0 → v1.2.0">v1.0.0 → … → v1.2.0</span>',
  );
  assert.equal(
    formatPluginVersionPill([`v${'9'.repeat(40)}`]),
    `<span class="badge badge-muted mono" title="v${'9'.repeat(32)}">v${'9'.repeat(32)}</span>`,
  );

  const detailStart = appJs.indexOf('function renderRunTaskDetail(group) {');
  const runsTabStart = appJs.indexOf('function renderRunsTab() {');
  assert.ok(detailStart > 0 && runsTabStart > detailStart, 'expected renderRunTaskDetail before renderRunsTab');
  const detailJs = appJs.slice(detailStart, runsTabStart);
  assert.ok(
    detailJs.includes(
      'const versionPillHtml = formatPluginVersionPill(group.pluginVersions?.length ? group.pluginVersions : group.latestPluginVersion ? [group.latestPluginVersion] : []);',
    ),
    'expected versionPillHtml computation in renderRunTaskDetail',
  );
  assert.ok(
    detailJs.includes(
      '${group.conversationId ? `${convCopyRow}${wsBadges}${versionPillHtml}` : `<div class="runs-detail-title">${esc(title)}</div>${wsBadges}${versionPillHtml}`}',
    ),
    'expected version pill after workspace badges in both session header branches',
  );

  const cardStart = appJs.indexOf("function renderRunCard(r, { blockTitle = '' } = {}) {");
  const statusStart = appJs.indexOf('function runStatusBadgeClass(status) {');
  assert.ok(cardStart > 0 && statusStart > cardStart, 'expected renderRunCard before runStatusBadgeClass');
  const cardJs = appJs.slice(cardStart, statusStart);
  assert.ok(
    cardJs.includes(
      "const runVer = typeof r?.pluginVersion === 'string' ? r.pluginVersion.trim().replace(/^v/iu, '').trim().slice(0, 32) : '';",
    ),
    'expected runVer normalization in renderRunCard',
  );
  const slotTitleIdx = cardJs.indexOf('<div class="slot-title">');
  const hostBadgeIdx = cardJs.indexOf("r.hostSurface && r.hostSurface !== 'app'", slotTitleIdx);
  const runVerBadgeIdx = cardJs.indexOf(
    "${runVer ? `<span class=\"badge badge-muted mono\">v${esc(runVer)}</span>` : ''}",
    slotTitleIdx,
  );
  const timestampIdx = cardJs.indexOf('<span class="muted">${esc(formatLocalTimestamp(r.startedAt, r.completedAt))}', slotTitleIdx);
  assert.ok(hostBadgeIdx > slotTitleIdx, 'expected hostSurface badge in renderRunCard slot-title');
  assert.ok(runVerBadgeIdx > hostBadgeIdx, 'expected version badge after hostSurface badge');
  assert.ok(timestampIdx > runVerBadgeIdx, 'expected version badge before timestamp');
});

function extractAppFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected ${signature}`);
  const parenStart = source.indexOf('(', start);
  let pDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i++) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  assert.ok(parenEnd >= 0, `unbalanced params in ${signature}`);
  const braceStart = source.indexOf('{', parenEnd + 1);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail(`unbalanced braces in ${signature}`);
}

test('groupRunsIntoTasks and renderRunCard handle canonical-first token aliases without double-counting or dropping zero', async () => {
  const groups = groupRunsIntoTasks([
    {
      id: 'mixed-canonical',
      conversationId: 'conv-tokens',
      stage: 'plan',
      status: 'succeeded',
      startedAt: iso(0),
      completedAt: iso(1),
      usage: { input_tokens: 120, prompt_tokens: 999, output_tokens: 30, completion_tokens: 888 },
    },
    {
      id: 'mixed-alias-only',
      conversationId: 'conv-tokens',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(2),
      completedAt: iso(3),
      usage: { prompt_tokens: 50, completion_tokens: 20 },
    },
    {
      id: 'mixed-canonical-zero',
      conversationId: 'conv-tokens',
      stage: 'implement',
      status: 'succeeded',
      startedAt: iso(4),
      completedAt: iso(5),
      usage: { input_tokens: 0, prompt_tokens: 500, output_tokens: 0, completion_tokens: 200 },
    },
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].totalInputTokens, 170);
  assert.equal(groups[0].totalOutputTokens, 50);
  assert.equal(groups[0].tasks.length, 1);
  assert.equal(groups[0].tasks[0].totalInputTokens, 170);
  assert.equal(groups[0].tasks[0].totalOutputTokens, 50);

  const appJs = await readUiAppSource();
  const cardSrc = extractAppFunction(appJs, 'function renderRunCard(');
  assert.ok(cardSrc.includes('const inTok = r.usage.input_tokens ?? r.usage.prompt_tokens;'));
  assert.ok(cardSrc.includes('const outTok = r.usage.output_tokens ?? r.usage.completion_tokens;'));

  const renderRunCard = new Function(
    'tr',
    'esc',
    'providerDisplayName',
    'formatDuration',
    'formatLocalTimestamp',
    'getRunModeBadgeLabel',
    'getHtmlLang',
    'uiState',
    `${cardSrc}; return renderRunCard;`,
  )(
    (k, vars) => (k === 'runTokensSummary' ? `Tokens: in=${vars.input} / out=${vars.output}` : k),
    (v) => String(v ?? ''),
    (id) => id,
    (ms) => `${ms}ms`,
    (ts) => (ts ? new Date(ts).toISOString() : ''),
    (m) => m,
    () => 'en',
    { lang: 'en' },
  );

  const zeroHtml = renderRunCard({
    id: 'r-zero',
    stage: 'implement',
    status: 'succeeded',
    startedAt: iso(0),
    durationMs: 100,
    usage: { input_tokens: 0, prompt_tokens: 500, output_tokens: 0, completion_tokens: 200 },
    attempts: [],
  });
  assert.ok(zeroHtml.includes('Tokens: in=0 / out=0'));

  const dualHtml = renderRunCard({
    id: 'r-dual',
    stage: 'implement',
    status: 'succeeded',
    startedAt: iso(0),
    durationMs: 100,
    usage: { input_tokens: 120, prompt_tokens: 999, output_tokens: 30, completion_tokens: 888 },
    attempts: [],
  });
  assert.ok(dualHtml.includes('Tokens: in=120 / out=30'));

  const aliasHtml = renderRunCard({
    id: 'r-alias',
    stage: 'implement',
    status: 'succeeded',
    startedAt: iso(0),
    durationMs: 100,
    usage: { prompt_tokens: 50, completion_tokens: 20 },
    attempts: [],
  });
  assert.ok(aliasHtml.includes('Tokens: in=50 / out=20'));
});

test('active runs banner renders multi-branch targets and sameActiveRunBranches detects branch changes', async () => {
  const appJs = await readUiAppSource();
  const getBranchesSrc = extractAppFunction(appJs, 'function getActiveRunBranches(');
  const sameBranchesSrc = extractAppFunction(appJs, 'function sameActiveRunBranches(');
  const renderRunsTabSrc = extractAppFunction(appJs, 'function renderRunsTab(');

  const { getActiveRunBranches, sameActiveRunBranches } = new Function(
    `${getBranchesSrc}\n${sameBranchesSrc}\nreturn { getActiveRunBranches, sameActiveRunBranches };`,
  )();

  assert.deepEqual(getActiveRunBranches(null), []);
  assert.deepEqual(getActiveRunBranches({ branches: [null, { providerId: 'a', model: 'm1' }] }), [
    { providerId: 'a', model: 'm1' },
  ]);
  assert.equal(
    sameActiveRunBranches(
      { branches: [{ providerId: 'openai', model: 'gpt-5' }, { providerId: 'claude' }] },
      { branches: [{ providerId: 'openai', model: 'gpt-5' }, { providerId: 'claude', model: '' }] },
    ),
    true,
  );
  assert.equal(
    sameActiveRunBranches(
      { branches: [{ providerId: 'openai', model: 'gpt-5' }] },
      { branches: [{ providerId: 'openai', model: 'gpt-5' }, { providerId: 'claude', model: '' }] },
    ),
    false,
  );
  assert.equal(
    sameActiveRunBranches(
      { branches: [{ providerId: 'openai', model: 'gpt-5' }, { providerId: 'claude', model: 's1' }] },
      { branches: [{ providerId: 'claude', model: 's1' }, { providerId: 'openai', model: 'gpt-5' }] },
    ),
    false,
  );
  assert.equal(
    sameActiveRunBranches(
      { branches: [{ providerId: 'openai', model: 'gpt-5' }] },
      { branches: [{ providerId: 'openai', model: 'gpt-5-mini' }] },
    ),
    false,
  );
  assert.match(appJs, /p\.mode === n\.mode &&\s*sameActiveRunBranches\(p, n\)/u);

  const uiState = {
    selectedRunTaskKey: null,
    data: {
      runs: [],
      activeRuns: [
        {
          id: 'run-multi',
          stage: 'implement',
          mode: 'parallel',
          providerId: 'openai',
          model: 'gpt-5',
          elapsedMs: 1200,
          branches: [
            { providerId: 'openai', model: 'gpt-5' },
            { providerId: 'claude', model: '' },
          ],
        },
        {
          id: 'run-single',
          stage: 'plan',
          mode: 'serial',
          providerId: 'agy',
          model: 'gemini-pro',
          elapsedMs: 500,
          branches: [],
        },
      ],
    },
  };
  const escForTest = (v) =>
    String(v ?? '')
      .replace(/&/gu, '&amp;')
      .replace(/</gu, '&lt;')
      .replace(/>/gu, '&gt;')
      .replace(/"/gu, '&quot;')
      .replace(/'/gu, '&#39;');
  const displayNames = { openai: 'OpenAI <Test>', claude: 'Claude', agy: 'Antigravity' };
  const renderRunsTab = new Function(
    'uiState',
    'getActiveRunsList',
    'getActiveRunBranches',
    'getRunModeBadgeLabel',
    'providerDisplayName',
    'formatDuration',
    'formatBytes',
    'FALLBACK_VERSION',
    'groupRunsIntoTasks',
    'renderRunTaskTab',
    'renderRunTaskDetail',
    'tr',
    'esc',
    'byId',
    'domId',
    'idAttrs',
    'qs',
    'qsa',
    'extensions',
    'callTool',
    'runMutation',
    'showToast',
    'render',
    'renderAfterMutation',
    'isConfigLockedByActiveRun',
    'isEditingFormInput',
    'formatLocalTimestamp',
    'openExternalUrl',
    'copyTextToClipboard',
    'selectCopyShortcutToast',
    'translateServerMessage',
    'translateUpdaterLog',
    'syncHeaderHealth',
    'ensureUpdatePolling',
    'refreshStateAfterUpdate',
    'showApplyUpdateToast',
    'writeDismissedUpdateVersion',
    'topUpdateBtn',
    'panelRoot',
    'computeDiagnosticsInsights',
    `${renderRunsTabSrc}; return renderRunsTab;`,
  )(
    uiState,
    () => uiState.data.activeRuns,
    getActiveRunBranches,
    (m) => `mode:${m}`,
    (id) => displayNames[id] || id,
    (ms) => `${ms}ms`,
    (b) => `${b}B`,
    '1.2.1',
    () => [],
    () => '',
    () => '',
    (k) => k,
    escForTest,
    () => null,
    (n) => n,
    (n) => `id="${n}" data-id="${n}"`,
    () => null,
    () => [],
    {},
    async () => ({}),
    async () => {},
    () => {},
    () => {},
    () => {},
    () => false,
    () => false,
    () => '',
    () => {},
    async () => true,
    () => '',
    (_l, m) => m,
    (m) => m,
    () => {},
    () => {},
    async () => ({}),
    () => {},
    () => {},
    null,
    null,
    () => ({ summary: { totalFindings: 0, warnCount: 0, infoCount: 0 }, findings: [] }),
  );

  const html = renderRunsTab();
  assert.ok(html.includes('<code>OpenAI &lt;Test&gt;:gpt-5</code> · <code>Claude</code>'));
  assert.ok(html.includes('<code>Antigravity:gemini-pro</code>'));
});

test('groupRunsIntoTasks keeps interleaved legacy runs grouped per normalized hostSurface', () => {
  const runs = [
    { id: 'app-p1', stage: 'plan', status: 'succeeded', startedAt: iso(0), completedAt: iso(1), hostSurface: 'App', taskTitle: 'App task' },
    { id: 'cli-p1', stage: 'plan', status: 'succeeded', startedAt: iso(2), completedAt: iso(3), hostSurface: ' CLI ', taskTitle: 'CLI task' },
    { id: 'ide-p1', stage: 'plan', status: 'succeeded', startedAt: iso(4), completedAt: iso(5), hostSurface: 'IDE', taskTitle: 'IDE task' },
    { id: 'app-i1', stage: 'implement', status: 'succeeded', startedAt: iso(6), completedAt: iso(7), hostSurface: 'app', taskTitle: 'App task' },
    { id: 'cli-i1', stage: 'implement', status: 'succeeded', startedAt: iso(8), completedAt: iso(9), hostSurface: 'cli', taskTitle: 'CLI task' },
    { id: 'ide-i1', stage: 'implement', status: 'succeeded', startedAt: iso(10), completedAt: iso(11), hostSurface: 'ide', taskTitle: 'IDE task' },
  ];

  const groups = groupRunsIntoTasks(runs);
  assert.equal(groups.length, 3);
  const byKey = new Map(groups.map((g) => [g.key, g]));
  assert.equal(byKey.get('app-p1')?.totalRuns, 2);
  assert.deepEqual(byKey.get('app-p1')?.planRuns.map((r) => r.id), ['app-p1']);
  assert.deepEqual(byKey.get('app-p1')?.implementRuns.map((r) => r.id), ['app-i1']);
  assert.deepEqual(byKey.get('app-p1')?.hostSurfaces, ['app']);

  assert.equal(byKey.get('cli-p1')?.totalRuns, 2);
  assert.deepEqual(byKey.get('cli-p1')?.planRuns.map((r) => r.id), ['cli-p1']);
  assert.deepEqual(byKey.get('cli-p1')?.implementRuns.map((r) => r.id), ['cli-i1']);
  assert.deepEqual(byKey.get('cli-p1')?.hostSurfaces, ['cli']);

  assert.equal(byKey.get('ide-p1')?.totalRuns, 2);
  assert.deepEqual(byKey.get('ide-p1')?.planRuns.map((r) => r.id), ['ide-p1']);
  assert.deepEqual(byKey.get('ide-p1')?.implementRuns.map((r) => r.id), ['ide-i1']);
  assert.deepEqual(byKey.get('ide-p1')?.hostSurfaces, ['ide']);
});

test('groupRunsIntoTasks keeps equal-start plan and implement paired even when implement finishes first', () => {
  const start = '2026-01-01T10:00:00.000Z';
  const runs = [
    {
      id: 'impl-fast',
      conversationId: 'conv-tie',
      stage: 'implement',
      status: 'failed',
      startedAt: start,
      completedAt: '2026-01-01T10:00:01.000Z',
      hostSurface: 'app',
      taskTitle: 'Same ms pair',
    },
    {
      id: 'plan-slow',
      conversationId: 'conv-tie',
      stage: 'plan',
      status: 'succeeded',
      startedAt: start,
      completedAt: '2026-01-01T10:00:05.000Z',
      hostSurface: 'app',
      taskTitle: 'Same ms pair',
    },
  ];

  const groups = groupRunsIntoTasks(runs);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].tasks.length, 1, 'plan and implement must remain paired in a single task block');
  assert.equal(groups[0].tasks[0].planRuns.length, 1);
  assert.equal(groups[0].tasks[0].implementRuns.length, 1);
  assert.equal(groups[0].tasks[0].planRuns[0].id, 'plan-slow');
  assert.equal(groups[0].tasks[0].implementRuns[0].id, 'impl-fast');
});

test('Round 1 run-groups: parallel block reuse, malformed timestamp guard, stage status parity, key dedup, and legacy ts=0/array guards', () => {
  const parallel = groupRunsIntoTasks([
    { id: 'r1', conversationId: 'c1', stage: 'plan', sessionTitle: 'Auth fix', status: 'succeeded', startedAt: '2026-01-01T10:00:00.000Z', completedAt: '2026-01-01T10:00:10.000Z' },
    { id: 'r2', conversationId: 'c1', stage: 'plan', sessionTitle: 'UI polish', status: 'succeeded', startedAt: '2026-01-01T10:01:00.000Z', completedAt: '2026-01-01T10:01:10.000Z' },
    { id: 'r3', conversationId: 'c1', stage: 'implement', sessionTitle: 'Auth fix', status: 'succeeded', startedAt: '2026-01-01T10:05:00.000Z', completedAt: '2026-01-01T10:05:10.000Z' },
    { id: 'r4', conversationId: 'c1', stage: 'implement', sessionTitle: 'UI polish', status: 'succeeded', startedAt: '2026-01-01T10:06:00.000Z', completedAt: '2026-01-01T10:06:10.000Z' },
  ]);
  assert.equal(parallel[0].tasks.length, 2, 'interleaved parallel runs with same sessionTitle must reuse existing task block');
  assert.equal(parallel[0].tasks[0].title, 'UI polish');
  assert.equal(parallel[0].tasks[1].title, 'Auth fix');

  const malformed = groupRunsIntoTasks([
    { id: 'bad1', conversationId: 'c-bad', stage: 'plan', status: 'succeeded', startedAt: 'bad-date', completedAt: '2026-01-01T10:01:00.000Z' },
  ]);
  assert.equal(malformed[0].startedAt, '2026-01-01T10:01:00.000Z');
  assert.equal(malformed[0].latestAt, '2026-01-01T10:01:00.000Z');

  const overlap = groupRunsIntoTasks([
    { id: 'oA', conversationId: 'c-ov', stage: 'implement', status: 'failed', startedAt: '2026-01-01T10:00:00.000Z', completedAt: '2026-01-01T10:05:00.000Z' },
    { id: 'oB', conversationId: 'c-ov', stage: 'implement', status: 'succeeded', startedAt: '2026-01-01T10:01:00.000Z', completedAt: '2026-01-01T10:02:00.000Z' },
  ]);
  assert.equal(overlap[0].status, 'failed');
  assert.equal(overlap[0].latestImplementStatus, 'failed', 'stage mini-badge status must align with group activity status');

  const sameMs = groupRunsIntoTasks([
    { conversationId: 'c-ms', stage: 'plan', sessionTitle: 'A', status: 'succeeded', startedAt: '2026-01-01T10:00:00.000Z' },
    { conversationId: 'c-ms', stage: 'plan', sessionTitle: 'B', status: 'succeeded', startedAt: '2026-01-01T10:00:00.000Z' },
  ]);
  assert.notEqual(sameMs[0].tasks[0].key, sameMs[0].tasks[1].key, 'same-ms tasks without id must have unique keys');

  const legacy = groupRunsIntoTasks([
    { id: 'l1', stage: 'implement', taskTitle: 'Fix login', status: 'succeeded' },
    { id: 'l2', stage: 'implement', taskTitle: 'Refactor CSS', status: 'succeeded' },
    ['phantom'],
  ]);
  assert.equal(legacy.length, 2, 'unrelated ts=0 legacy runs must not merge and array entries must be rejected');
});

test('Round 1 styles.css includes narrow overlay scrollbar thumb and :disabled form/switch styles', async () => {
  const css = await readUiStylesSource();
  const mediaStart = css.indexOf('@media (max-width: 680px)');
  const mediaSlice = css.slice(mediaStart, mediaStart + 1600);
  assert.match(mediaSlice, /\.runs-task-list\.runs-overlay-scroll::-webkit-scrollbar-thumb\s*\{[^}]*var\(--scrollbar-thumb\)/s);
  assert.match(css, /input\[type="text"\]:disabled[\s\S]*cursor:\s*not-allowed/);
  assert.match(css, /\.brew-switch-wrap:has\(input:disabled\)/);
  assert.match(css, /\.btn-danger:hover:not\(:disabled\)/);
});

test('groupRunsIntoTasks, renderRunCard, and renderRunsTab support stage: chat traces without leaking filter onto AGY', async () => {
  // 1. Mixed plan + implement + chat sharing a conversationId stay grouped together
  const mixed = groupRunsIntoTasks([
    { id: 'c1', conversationId: 'conv-mix', stage: 'chat', status: 'succeeded', startedAt: iso(0), completedAt: iso(1), durationMs: 200, usage: { input_tokens: 100, output_tokens: 40 } },
    { id: 'p1', conversationId: 'conv-mix', stage: 'plan', status: 'succeeded', startedAt: iso(2), completedAt: iso(3), durationMs: 500, taskTitle: 'Add cache' },
    { id: 'i1', conversationId: 'conv-mix', stage: 'implement', status: 'succeeded', startedAt: iso(4), completedAt: iso(5), durationMs: 700, taskTitle: 'Add cache' },
    { id: 'c2', conversationId: 'conv-mix', stage: 'chat', status: 'failed', startedAt: iso(6), completedAt: iso(7), durationMs: 150, usage: { input_tokens: 50, output_tokens: 10 } },
  ]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].planRuns.length, 1);
  assert.equal(mixed[0].implementRuns.length, 1);
  assert.equal(mixed[0].chatRuns.length, 2);
  assert.equal(mixed[0].totalRuns, 4);
  assert.equal(mixed[0].latestChatStatus, 'failed');
  assert.equal(mixed[0].totalInputTokens, 150);
  assert.equal(mixed[0].totalOutputTokens, 50);

  // 2. Standalone chat session (no plan/implement)
  const chatOnly = groupRunsIntoTasks([
    { id: 'co1', conversationId: 'conv-chat', stage: 'chat', status: 'succeeded', startedAt: iso(10), completedAt: iso(11), durationMs: 120 },
    { id: 'co2', conversationId: 'conv-chat', stage: 'chat', status: 'succeeded', startedAt: iso(12), completedAt: iso(13), durationMs: 140 },
  ]);
  assert.equal(chatOnly.length, 1);
  assert.equal(chatOnly[0].tasks.length, 1, 'consecutive chat runs in same session group into one chat block');
  assert.equal(chatOnly[0].tasks[0].chatRuns.length, 2);

  // 3. Legacy runs without conversationId keep chat isolated from workflow runs
  const legacyMixed = groupRunsIntoTasks([
    { id: 'lg-c1', stage: 'chat', status: 'succeeded', startedAt: iso(0), completedAt: iso(1), hostSurface: 'opencode' },
    { id: 'lg-i1', stage: 'implement', status: 'succeeded', startedAt: iso(2), completedAt: iso(3), hostSurface: 'opencode' },
    { id: 'lg-c2', stage: 'chat', status: 'succeeded', startedAt: iso(4), completedAt: iso(5), hostSurface: 'opencode' },
  ]);
  assert.equal(legacyMixed.length, 3, 'legacy chat and workflow runs must not merge into each other');

  // 4. renderRunCard uses badge-muted + statsStageChat for stage === 'chat'
  const appJs = await readUiAppSource();
  const cardSrc = extractAppFunction(appJs, 'function renderRunCard(');
  const renderRunCard = new Function(
    'tr', 'esc', 'providerDisplayName', 'formatDuration', 'formatLocalTimestamp', 'getRunModeBadgeLabel', 'getHtmlLang', 'uiState',
    `${cardSrc}; return renderRunCard;`,
  )(
    (k) => k, (v) => String(v ?? ''), (id) => id, (ms) => `${ms}ms`, () => '', (m) => m, () => 'en', { lang: 'en' },
  );
  const chatCardHtml = renderRunCard({
    id: 'ch1',
    stage: 'chat',
    status: 'succeeded',
    startedAt: iso(0),
    durationMs: 90,
    outputTruncated: true,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 600, reasoning_tokens: 60 },
    wastedUsage: { total_tokens: 50 },
    attempts: [],
  });
  assert.match(chatCardHtml, /badge badge-muted">statsStageChat<\/span>/u);
  assert.match(chatCardHtml, /data-run-filter-log="ch1"/u);
  assert.match(chatCardHtml, /runTagTruncated/u);
  assert.match(chatCardHtml, /runTagCache/u);
  assert.match(chatCardHtml, /runTagThink/u);
  assert.match(chatCardHtml, /runTagWasted/u);

  // 5. renderRunsTab shows stage filter only when extensions.stats.supportsSourceFilter / extensions.runs.supportsChatTraces is true
  const renderRunsTabSrc = extractAppFunction(appJs, 'function renderRunsTab(');
  const mkTabsRenderer = (extensions, runsStageFilter = 'all') =>
    new Function(
      'uiState', 'getActiveRunsList', 'getActiveRunBranches', 'getRunModeBadgeLabel', 'providerDisplayName', 'formatDuration',
      'formatBytes', 'FALLBACK_VERSION', 'groupRunsIntoTasks', 'renderRunTaskTab', 'renderRunTaskDetail', 'tr', 'esc',
      'byId', 'domId', 'idAttrs', 'qs', 'qsa', 'extensions', 'callTool', 'runMutation', 'showToast', 'render', 'renderAfterMutation',
      'isConfigLockedByActiveRun', 'isEditingFormInput', 'formatLocalTimestamp', 'openExternalUrl', 'copyTextToClipboard',
      'selectCopyShortcutToast', 'translateServerMessage', 'translateUpdaterLog', 'syncHeaderHealth', 'ensureUpdatePolling',
      'refreshStateAfterUpdate', 'showApplyUpdateToast', 'writeDismissedUpdateVersion', 'topUpdateBtn', 'panelRoot', 'computeDiagnosticsInsights',
      `${renderRunsTabSrc}; return renderRunsTab;`,
    )(
      {
        selectedRunTaskKey: null,
        runsStageFilter,
        data: {
          runs: [
            { id: 'r-p', stage: 'plan', status: 'succeeded' },
            { id: 'r-c', stage: 'chat', status: 'succeeded' },
          ],
          activeRuns: [],
        },
      },
      () => [], () => [], () => '', (id) => id, (ms) => `${ms}ms`, (b) => `${b}B`, '3.7.0',
      (arr) => arr.map((r) => ({ key: r.id, index: 1 })), () => '', () => '', (k) => k, (v) => String(v ?? ''),
      () => null, (n) => n, (n) => `id="${n}"`, () => null, () => [], extensions,
      async () => ({}), async () => {}, () => {}, () => {}, () => {}, () => false, () => false, () => '', () => {},
      async () => true, () => '', (_l, m) => m, (m) => m, () => {}, () => {}, async () => ({}), () => {}, () => {}, null, null,
      () => ({ summary: { totalFindings: 0, warnCount: 0, infoCount: 0 }, findings: [] }),
    );

  const agyHtml = mkTabsRenderer({})('all');
  assert.doesNotMatch(agyHtml, /data-runs-stage-filter=/u, 'AGY must not render chat stage filter in Runs tab');
  const dshAllHtml = mkTabsRenderer({ stats: { supportsSourceFilter: true } })('all');
  assert.match(dshAllHtml, /data-runs-stage-filter="all"/u);
  assert.match(dshAllHtml, /data-runs-stage-filter="plan"/u);
  assert.match(dshAllHtml, /data-runs-stage-filter="implement"/u);
  assert.match(dshAllHtml, /data-runs-stage-filter="chat"/u);
  const dshChatHtml = mkTabsRenderer({ stats: { supportsSourceFilter: true } }, 'chat')();
  assert.match(dshChatHtml, /aria-pressed="true"[^>]*data-runs-stage-filter="chat"/u);

  // 6. R1-P1-11 & R1-P1-12: partial DOM patchers must keep runs-task-list scrollbar alive & invalidate render cache
  assert.match(appJs, /bindCustomVScrollbars\(panelRoot\)/u, 'activateRunTask must rebind panelRoot scrollbars');
  assert.doesNotMatch(appJs, /bindCustomVScrollbars\(detailShell\)/u, 'activateRunTask must not destroy sibling scrollbars');
  assert.match(appJs, /function invalidateRenderCache\(\)/u);
  assert.match(appJs, /data-stats-source-host/u);
  assert.match(appJs, /data-stats-empty-notice-host/u);
  // R2-P1-5: providers model picker mutations must invalidate render cache & patchModelCatalogInPlace invalidates unconditionally
  const updatePickerSrc = extractAppFunction(appJs, 'const updateModelPickerStatsAndButtons =');
  assert.match(updatePickerSrc, /invalidateRenderCache\?\.\(\)/u);
  const patchCatalogSrc = extractAppFunction(appJs, 'const patchModelCatalogInPlace =');
  const bodyIdx = patchCatalogSrc.indexOf('bodyEl.innerHTML =');
  const invIdx = patchCatalogSrc.indexOf('invalidateRenderCache?.()', bodyIdx);
  assert.ok(bodyIdx > 0 && invIdx > bodyIdx, 'patchModelCatalogInPlace must invalidate render cache unconditionally after bodyEl.innerHTML');

  // renderRunTaskTab emits mini badges for colabRuns and policyRuns when present
  const tabFnSrc = extractAppFunction(appJs, 'function renderRunTaskTab(');
  const renderRunTaskTab = new Function(
    'toSafeDomId', 'resolveRunTaskTitle', 'esc', 'runStatusBadgeClass', 'tr', 'domId', 'formatQueryTime', 'formatDuration',
    `${tabFnSrc}; return renderRunTaskTab;`,
  )(
    (k) => k, () => 'Task', (v) => String(v ?? ''), () => 'badge-ok', (k) => k, (id) => id, () => '', (ms) => `${ms}ms`,
  );
  const tabHtml = renderRunTaskTab({
    key: 'g1',
    status: 'succeeded',
    planRuns: [],
    implementRuns: [],
    chatRuns: [],
    colabRuns: [{ status: 'succeeded' }],
    policyRuns: [{ status: 'aborted' }],
  }, true);
  assert.match(tabHtml, /runsStageColabShort/u);
  assert.match(tabHtml, /runsStagePolicyShort/u);
});
