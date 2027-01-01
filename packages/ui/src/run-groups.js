/**
 * Pure session-level grouping for Runs trace history.
 * Groups runs sharing a conversationId into a single session regardless of stage,
 * time gap, host surface, or task title. Legacy runs without a conversationId fall
 * back to pairing plan + implement runs by host surface within a bounded time window
 * or matching task title.
 * Zero Node built-ins so it can be imported by both UI and tests.
 */

export const PAIRING_WINDOW_MS = 45 * 60 * 1000;

function parseIsoMs(raw) {
  if (!raw) return NaN;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : NaN;
}

function runTimestamp(run) {
  const s = parseIsoMs(run?.startedAt);
  if (Number.isFinite(s)) return s;
  const c = parseIsoMs(run?.completedAt);
  return Number.isFinite(c) ? c : 0;
}

function completedTimestamp(run) {
  const c = parseIsoMs(run?.completedAt);
  return Number.isFinite(c) ? c : 0;
}

function activityTimestamp(run) {
  const c = parseIsoMs(run?.completedAt);
  if (Number.isFinite(c)) return c;
  const s = parseIsoMs(run?.startedAt);
  return Number.isFinite(s) ? s : 0;
}

function compareActivityAsc(a, b) {
  if (a.activityTs !== b.activityTs) return a.activityTs - b.activityTs;
  return compareChronoTupleAsc(a, b);
}

function normalizeSurface(run) {
  return String(run?.hostProfile || run?.hostSurface || 'app').trim().toLowerCase() || 'app';
}

function normalizeText(value) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function normalizeTitle(run) {
  return normalizeText(run?.taskTitle);
}

function normalizeSessionTitle(run) {
  return normalizeText(run?.sessionTitle);
}

function normalizeConversationId(run) {
  const raw = run?.sessionId ?? run?.conversationId;
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, '').trim();
}

function normalizeStage(run) {
  const raw = String(run?.stage || '').trim().toLowerCase();
  if (raw === 'plan') return 'plan';
  if (raw === 'chat') return 'chat';
  if (raw === 'colab') return 'colab';
  if (raw === 'policy') return 'policy';
  return 'implement';
}

function normalizePluginVersion(run) {
  if (typeof run?.pluginVersion !== 'string') return '';
  return run.pluginVersion.trim().replace(/^v/iu, '').trim().slice(0, 32);
}

function collectPluginVersions(entries) {
  const pluginVersions = [];
  let latestPluginVersion = '';
  for (const entry of entries) {
    const version = entry.pluginVersion || '';
    if (!version) continue;
    latestPluginVersion = version;
    if (!pluginVersions.includes(version)) pluginVersions.push(version);
  }
  return { pluginVersions, latestPluginVersion };
}

function compareEntriesAsc(a, b) {
  const cmp = compareChronoTupleAsc(a, b);
  if (cmp !== 0) return cmp;
  // Store history is newest-first; on fully tied timestamps prefer the older
  // input entry first so chronological order stays stable across refreshes.
  return b.origIndex - a.origIndex;
}

function compareChronoTupleAsc(a, b) {
  if (a.ts !== b.ts) return a.ts - b.ts;
  const stageRank = (s) => (s === 'plan' ? 0 : s === 'implement' ? 1 : s === 'chat' ? 2 : s === 'colab' ? 3 : 4);
  const aStagePrio = stageRank(a.stage);
  const bStagePrio = stageRank(b.stage);
  if (aStagePrio !== bStagePrio) return aStagePrio - bStagePrio;
  return a.completedTs - b.completedTs;
}

function basename(filePath) {
  const raw = String(filePath ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/[\\/]+/u).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function firstChangedFile(runs) {
  for (const run of runs) {
    if (!run || !Array.isArray(run.changedFiles)) continue;
    for (const file of run.changedFiles) {
      if (typeof file === 'string' && file.trim()) return file.trim();
    }
  }
  return '';
}

function finitePositive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pickValidTimestampStr(primary, secondary) {
  if (Number.isFinite(parseIsoMs(primary))) return String(primary);
  if (Number.isFinite(parseIsoMs(secondary))) return String(secondary);
  return '';
}

function buildGroupTasks(groupEntries, groupKey, newestFirst) {
  const rawBlocks = [];
  const blocksBySessionTitle = new Map();
  let curBlock = null;

  for (const entry of groupEntries) {
    const existingByTitle = entry.normSessionTitle
      ? blocksBySessionTitle.get(entry.normSessionTitle) || null
      : null;
    if (existingByTitle) {
      if (!existingByTitle._normTaskTitle && entry.normTitle) {
        existingByTitle._normTaskTitle = entry.normTitle;
      }
      existingByTitle._latestTs = Math.max(existingByTitle._latestTs, entry.ts);
      existingByTitle._latestActivityTs = Math.max(existingByTitle._latestActivityTs, entry.activityTs);
      existingByTitle.entries.push(entry);
      if (entry.stage === 'plan') existingByTitle.planEntries.push(entry);
      else if (entry.stage === 'chat') existingByTitle.chatEntries.push(entry);
      else if (entry.stage === 'colab') existingByTitle.colabEntries.push(entry);
      else if (entry.stage === 'policy') existingByTitle.policyEntries.push(entry);
      else existingByTitle.implementEntries.push(entry);
      curBlock = existingByTitle;
      continue;
    }

    const curTitles = curBlock
      ? [curBlock._normSessionTitle, curBlock._normTaskTitle].filter(Boolean)
      : [];
    const entryTitles = [entry.normSessionTitle, entry.normTitle].filter(Boolean);
    const titleMatches = entryTitles.some((title) => curTitles.includes(title));
    const sameSessionTitle = Boolean(
      curBlock &&
        curBlock._normSessionTitle &&
        entry.normSessionTitle &&
        curBlock._normSessionTitle === entry.normSessionTitle,
    );
    const curIsChatOnly = Boolean(
      curBlock &&
        curBlock.chatEntries.length > 0 &&
        curBlock.planEntries.length === 0 &&
        curBlock.implementEntries.length === 0,
    );
    const attachConsecutiveChat =
      entry.stage === 'chat' &&
      curIsChatOnly &&
      !(
        curBlock._normSessionTitle &&
        entry.normSessionTitle &&
        curBlock._normSessionTitle !== entry.normSessionTitle
      );

    if (
      curBlock === null ||
      (entry.stage === 'chat' && !attachConsecutiveChat) ||
      (entry.stage !== 'chat' && curIsChatOnly) ||
      (curBlock._normSessionTitle &&
        entry.normSessionTitle &&
        curBlock._normSessionTitle !== entry.normSessionTitle) ||
      (entry.stage === 'plan' && !sameSessionTitle) ||
      (entry.stage === 'implement' &&
        (entry.ts <= 0 || curBlock._latestTs <= 0 || entry.ts - curBlock._latestTs > PAIRING_WINDOW_MS) &&
        !titleMatches)
    ) {
      curBlock = {
        entries: [],
        planEntries: [],
        implementEntries: [],
        chatEntries: [],
        colabEntries: [],
        policyEntries: [],
        _normSessionTitle: entry.normSessionTitle || '',
        _normTaskTitle: entry.normTitle || '',
        _latestTs: entry.ts,
        _latestActivityTs: entry.activityTs,
      };
      rawBlocks.push(curBlock);
      if (curBlock._normSessionTitle) {
        blocksBySessionTitle.set(curBlock._normSessionTitle, curBlock);
      }
    } else {
      if (!curBlock._normSessionTitle && entry.normSessionTitle) {
        curBlock._normSessionTitle = entry.normSessionTitle;
        blocksBySessionTitle.set(curBlock._normSessionTitle, curBlock);
      }
      if (!curBlock._normTaskTitle && entry.normTitle) {
        curBlock._normTaskTitle = entry.normTitle;
      }
      curBlock._latestTs = Math.max(curBlock._latestTs, entry.ts);
      curBlock._latestActivityTs = Math.max(curBlock._latestActivityTs, entry.activityTs);
    }

    curBlock.entries.push(entry);
    if (entry.stage === 'plan') curBlock.planEntries.push(entry);
    else if (entry.stage === 'chat') curBlock.chatEntries.push(entry);
    else if (entry.stage === 'colab') curBlock.colabEntries.push(entry);
    else if (entry.stage === 'policy') curBlock.policyEntries.push(entry);
    else curBlock.implementEntries.push(entry);
  }

  const seenTaskKeys = new Set();
  const tasks = rawBlocks.map((block, idx) => {
    const planEntries = [...block.planEntries].sort(newestFirst);
    const implementEntries = [...block.implementEntries].sort(newestFirst);
    const chatEntries = [...block.chatEntries].sort(newestFirst);
    const colabEntries = [...block.colabEntries].sort(newestFirst);
    const policyEntries = [...block.policyEntries].sort(newestFirst);
    const planRuns = planEntries.map((entry) => entry.run);
    const implementRuns = implementEntries.map((entry) => entry.run);
    const chatRuns = chatEntries.map((entry) => entry.run);
    const colabRuns = colabEntries.map((entry) => entry.run);
    const policyRuns = policyEntries.map((entry) => entry.run);

    const blockFirstRun = block.entries[0]?.run;
    const rawKey = `${groupKey}:task:${blockFirstRun?.id || pickValidTimestampStr(blockFirstRun?.startedAt, blockFirstRun?.completedAt) || idx + 1}`;
    let key = rawKey;
    if (seenTaskKeys.has(key)) {
      key = `${rawKey}:${idx + 1}`;
    }
    seenTaskKeys.add(key);

    let sessionTitle = '';
    for (const entry of block.entries) {
      const candidate = String(entry.run?.sessionTitle ?? '').trim();
      if (candidate) {
        sessionTitle = candidate;
        break;
      }
    }

    let taskTitle = '';
    for (const entry of [...block.planEntries, ...block.implementEntries]) {
      const candidate = String(entry.run?.taskTitle ?? '').trim();
      if (candidate) {
        taskTitle = candidate;
        break;
      }
    }

    const title = sessionTitle || taskTitle || '';

    const workspaceNames = [];
    for (const entry of [...block.entries].sort(newestFirst)) {
      const candidate = String(entry.run?.workspaceName ?? '').trim();
      if (candidate && !workspaceNames.includes(candidate)) workspaceNames.push(candidate);
    }
    const workspaceName = workspaceNames[0] || '';

    const latestEntry = block.entries.reduce(
      (latest, entry) => (entry.activityTs >= latest.activityTs ? entry : latest),
      block.entries[0],
    );
    const latestRun = latestEntry.run;
    const latestAt = pickValidTimestampStr(latestRun?.completedAt, latestRun?.startedAt);

    const statusEntry = block.entries.reduce(
      (latest, entry) => (compareActivityAsc(entry, latest) >= 0 ? entry : latest),
      block.entries[0],
    );
    const rawStatus = String(statusEntry.run?.status || '').trim().toLowerCase();
    const status = rawStatus === 'succeeded' ? 'succeeded' : rawStatus === 'aborted' ? 'aborted' : 'failed';

    const hostSurfaces = [];
    let totalDurationMs = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (const entry of block.entries) {
      const run = entry.run;
      totalDurationMs += finitePositive(run?.durationMs);
      if (!hostSurfaces.includes(entry.surface)) hostSurfaces.push(entry.surface);

      const usage = run?.usage && typeof run.usage === 'object' ? run.usage : null;
      if (usage) {
        totalInputTokens += finitePositive(usage.input_tokens ?? usage.prompt_tokens);
        totalOutputTokens += finitePositive(usage.output_tokens ?? usage.completion_tokens);
      }
    }

    const sampleSource = firstChangedFile(implementRuns) || firstChangedFile(planRuns);
    const startedAt = pickValidTimestampStr(blockFirstRun?.startedAt, blockFirstRun?.completedAt);
    const { pluginVersions, latestPluginVersion } = collectPluginVersions(block.entries);

    return {
      key,
      index: idx + 1,
      title,
      sessionTitle,
      taskTitle,
      workspaceName,
      workspaceNames,
      status,
      startedAt,
      latestAt,
      totalDurationMs,
      totalInputTokens,
      totalOutputTokens,
      planRuns,
      implementRuns,
      chatRuns,
      colabRuns,
      policyRuns,
      totalRuns: planRuns.length + implementRuns.length + chatRuns.length + colabRuns.length + policyRuns.length,
      hostSurfaces,
      pluginVersions,
      latestPluginVersion,
      sampleFile: basename(sampleSource),
      _latestActivityTs: block._latestActivityTs,
    };
  });

  tasks.sort((a, b) => {
    if (b._latestActivityTs !== a._latestActivityTs) return b._latestActivityTs - a._latestActivityTs;
    return b.index - a.index;
  });
  return tasks.map(({ _latestActivityTs, ...rest }) => rest);
}

export function groupRunsIntoTasks(runs = []) {
  const entries = (Array.isArray(runs) ? runs : [])
    .filter((run) => run && typeof run === 'object' && !Array.isArray(run))
    .map((run, origIndex) => ({
      run,
      origIndex,
      ts: runTimestamp(run),
      completedTs: completedTimestamp(run),
      activityTs: activityTimestamp(run),
      surface: normalizeSurface(run),
      normTitle: normalizeTitle(run),
      normSessionTitle: normalizeSessionTitle(run),
      stage: normalizeStage(run),
      conversationId: normalizeConversationId(run),
      pluginVersion: normalizePluginVersion(run),
    }))
    .sort(compareEntriesAsc);

  const sessionMap = new Map();
  const legacyGroups = [];
  const curLegacyBySurface = new Map();

  for (const entry of entries) {
    const { run, surface, normTitle, stage, ts, conversationId } = entry;

    if (conversationId !== '') {
      let sessionGroup = sessionMap.get(conversationId);
      if (!sessionGroup) {
        sessionGroup = {
          isSessionGroup: true,
          conversationId,
          entries: [],
          planEntries: [],
          implementEntries: [],
          chatEntries: [],
          colabEntries: [],
          policyEntries: [],
        };
        sessionMap.set(conversationId, sessionGroup);
      }
      sessionGroup.entries.push(entry);
      if (stage === 'plan') sessionGroup.planEntries.push(entry);
      else if (stage === 'chat') sessionGroup.chatEntries.push(entry);
      else if (stage === 'colab') sessionGroup.colabEntries.push(entry);
      else if (stage === 'policy') sessionGroup.policyEntries.push(entry);
      else sessionGroup.implementEntries.push(entry);
      continue;
    }

    let curLegacy = curLegacyBySurface.get(surface) || null;
    const curLegacyIsChatOnly = Boolean(
      curLegacy &&
        curLegacy.chatEntries.length > 0 &&
        curLegacy.planEntries.length === 0 &&
        curLegacy.implementEntries.length === 0,
    );
    const stageKindMatches =
      stage === 'chat' ? curLegacyIsChatOnly : Boolean(curLegacy && !curLegacyIsChatOnly);
    const canAttach =
      curLegacy !== null &&
      stageKindMatches &&
      ((ts > 0 && curLegacy._latestTs > 0 && ts - curLegacy._latestTs <= PAIRING_WINDOW_MS) ||
        Boolean(curLegacy._normTitle && normTitle && curLegacy._normTitle === normTitle));

    if (stage === 'plan' || !canAttach) {
      const group = {
        isSessionGroup: false,
        conversationId: '',
        hostSurface: surface,
        _normTitle: normTitle,
        _latestTs: ts,
        entries: [],
        planEntries: [],
        implementEntries: [],
        chatEntries: [],
        colabEntries: [],
        policyEntries: [],
      };
      legacyGroups.push(group);
      curLegacy = group;
      curLegacyBySurface.set(surface, group);
    } else {
      if (!curLegacy._normTitle && normTitle) curLegacy._normTitle = normTitle;
      if (ts > curLegacy._latestTs) curLegacy._latestTs = ts;
    }

    curLegacy.entries.push(entry);
    if (stage === 'plan') curLegacy.planEntries.push(entry);
    else if (stage === 'chat') curLegacy.chatEntries.push(entry);
    else if (stage === 'colab') curLegacy.colabEntries.push(entry);
    else if (stage === 'policy') curLegacy.policyEntries.push(entry);
    else curLegacy.implementEntries.push(entry);
  }

  const newestFirst = (a, b) => compareEntriesAsc(b, a);

  const seenGroupKeys = new Set();
  const prepared = [...sessionMap.values(), ...legacyGroups].map((group, groupIdx) => {
    const planEntries = [...group.planEntries].sort(newestFirst);
    const implementEntries = [...group.implementEntries].sort(newestFirst);
    const chatEntries = [...group.chatEntries].sort(newestFirst);
    const colabEntries = [...group.colabEntries].sort(newestFirst);
    const policyEntries = [...group.policyEntries].sort(newestFirst);
    const planRuns = planEntries.map((entry) => entry.run);
    const implementRuns = implementEntries.map((entry) => entry.run);
    const chatRuns = chatEntries.map((entry) => entry.run);
    const colabRuns = colabEntries.map((entry) => entry.run);
    const policyRuns = policyEntries.map((entry) => entry.run);

    const firstEntry = group.entries[0];
    const firstRun = firstEntry.run;
    const entriesNewestFirst = [...group.entries].sort(newestFirst);

    let sessionTitle = '';
    for (const entry of group.entries) {
      const candidate = String(entry.run?.sessionTitle ?? '').trim();
      if (candidate) {
        sessionTitle = candidate;
        break;
      }
    }
    const workspaceNames = [];
    for (const entry of entriesNewestFirst) {
      const candidate = String(entry.run?.workspaceName ?? '').trim();
      if (candidate && !workspaceNames.includes(candidate)) workspaceNames.push(candidate);
    }
    const workspaceName = workspaceNames[0] || '';

    const latestEntry = group.entries.reduce(
      (latest, entry) => (entry.activityTs >= latest.activityTs ? entry : latest),
      group.entries[0],
    );
    const latestRun = latestEntry.run;
    const latestAt = pickValidTimestampStr(latestRun?.completedAt, latestRun?.startedAt);
    const latestActivityTs = activityTimestamp(latestRun);

    const statusEntry = group.entries.reduce(
      (latest, entry) => (compareActivityAsc(entry, latest) >= 0 ? entry : latest),
      group.entries[0],
    );
    const rawStatus = String(statusEntry.run?.status || '').trim().toLowerCase();
    const status = rawStatus === 'succeeded' ? 'succeeded' : rawStatus === 'aborted' ? 'aborted' : 'failed';

    const normalizeStatus = (entry) => {
      if (!entry) return '';
      const raw = String(entry.run?.status || '').trim().toLowerCase();
      return raw === 'succeeded' ? 'succeeded' : raw === 'aborted' ? 'aborted' : 'failed';
    };
    const latestPlanEntry =
      group.planEntries.length > 0
        ? group.planEntries.reduce(
            (latest, entry) => (compareActivityAsc(entry, latest) >= 0 ? entry : latest),
            group.planEntries[0],
          )
        : null;
    const latestImplementEntry =
      group.implementEntries.length > 0
        ? group.implementEntries.reduce(
            (latest, entry) => (compareActivityAsc(entry, latest) >= 0 ? entry : latest),
            group.implementEntries[0],
          )
        : null;
    const latestChatEntry =
      group.chatEntries.length > 0
        ? group.chatEntries.reduce(
            (latest, entry) => (compareActivityAsc(entry, latest) >= 0 ? entry : latest),
            group.chatEntries[0],
          )
        : null;
    const latestPlanStatus = normalizeStatus(latestPlanEntry);
    const latestImplementStatus = normalizeStatus(latestImplementEntry);
    const latestChatStatus = normalizeStatus(latestChatEntry);

    let taskTitle = '';
    for (const entry of group.entries) {
      const candidate = String(entry.run?.taskTitle ?? '').trim();
      if (candidate) {
        taskTitle = candidate;
        break;
      }
    }

    const changedFiles = new Set();
    const hostSurfaces = [];
    let totalDurationMs = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (const entry of group.entries) {
      const run = entry.run;
      totalDurationMs += finitePositive(run?.durationMs);
      if (!hostSurfaces.includes(entry.surface)) hostSurfaces.push(entry.surface);

      const usage = run?.usage && typeof run.usage === 'object' ? run.usage : null;
      if (usage) {
        totalInputTokens += finitePositive(usage.input_tokens ?? usage.prompt_tokens);
        totalOutputTokens += finitePositive(usage.output_tokens ?? usage.completion_tokens);
      }

      if (Array.isArray(run?.changedFiles)) {
        for (const file of run.changedFiles) {
          if (typeof file === 'string' && file.trim()) changedFiles.add(file.trim());
        }
      }
    }

    const sampleSource = firstChangedFile(implementRuns) || firstChangedFile(planRuns);
    const startedAt = pickValidTimestampStr(firstRun?.startedAt, firstRun?.completedAt);
    const legacyBase = String(firstRun?.id || startedAt || '').trim();
    let key = group.isSessionGroup
      ? `conv:${group.conversationId}`
      : legacyBase || `legacy:${group.hostSurface || 'app'}:${groupIdx + 1}`;
    if (seenGroupKeys.has(key)) {
      key = `${key}:${group.hostSurface || 'app'}:${groupIdx + 1}`;
    }
    seenGroupKeys.add(key);
    const tasks = buildGroupTasks(group.entries, key, newestFirst);
    const { pluginVersions, latestPluginVersion } = collectPluginVersions(group.entries);

    return {
      key,
      index: 0,
      conversationId: group.isSessionGroup ? group.conversationId : '',
      isSessionGroup: Boolean(group.isSessionGroup),
      taskTitle,
      sessionTitle,
      tasks,
      workspaceName,
      workspaceNames,
      startedAt,
      latestAt,
      totalDurationMs,
      status,
      latestPlanStatus,
      latestImplementStatus,
      latestChatStatus,
      planRuns,
      implementRuns,
      chatRuns,
      colabRuns,
      policyRuns,
      totalRuns: planRuns.length + implementRuns.length + chatRuns.length + colabRuns.length + policyRuns.length,
      changedFilesCount: changedFiles.size,
      sampleFile: basename(sampleSource),
      hostSurfaces,
      pluginVersions,
      latestPluginVersion,
      totalInputTokens,
      totalOutputTokens,
      _latestActivityTs: latestActivityTs,
      _startedTs: runTimestamp(firstRun),
    };
  });

  prepared.sort((a, b) => {
    if (a._latestActivityTs !== b._latestActivityTs) return a._latestActivityTs - b._latestActivityTs;
    if (a._startedTs !== b._startedTs) return a._startedTs - b._startedTs;
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });

  prepared.forEach((group, idx) => {
    group.index = idx + 1;
    if (!group.key) group.key = `task-${group.index}`;
  });

  return prepared
    .map(({ _latestActivityTs, _startedTs, ...rest }) => rest)
    .sort((a, b) => b.index - a.index);
}

export const groupRunsIntoSessions = groupRunsIntoTasks;
