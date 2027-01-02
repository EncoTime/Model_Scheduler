/**
 * Native in-process Cordis hooks for Model Scheduler (DeepSeek Harness adapter).
 * Replaces external hooks.json + transcript.jsonl regex parsing with direct DSH events:
 *   - agent/pre-step (waterfall): capture trigger match and opt-out state
 *   - tools/pre-execute (waterfall): global-mode source-write gate
 *   - tools/result (emit): observe run_code_implement completion accurately
 *   - agent/disposed (emit): release per-session transient state
 */

import { detectUserOptOut, isProseDocPath } from '#core/triggers-core.mjs';
import { countEligibleStageModels } from '#dsh/store.mjs';
import { getActiveTriggerPhrases } from '#dsh/triggers.mjs';

export { detectUserOptOut };

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multi_edit',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const PROSE_DOC_EXT_RE = /\.(?:md|mdx|txt)$/iu;

function extractMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const block of msg.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function extractTextFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const hasAnyRole = messages.some((m) => m && typeof m === 'object' && typeof m.role === 'string');
  if (hasAnyRole) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') {
        return extractMessageText(messages[i]);
      }
    }
    return '';
  }
  return extractMessageText(messages[messages.length - 1]);
}

export function detectTriggerHit(text, triggers) {
  const lower = String(text ?? '').toLowerCase();
  if (!lower) return false;
  return getActiveTriggerPhrases(triggers).some((phrase) => lower.includes(phrase.toLowerCase()));
}

function extractTargetPathsFromArgs(args, depth = 0) {
  if (!args || typeof args !== 'object' || depth > 3) return [];
  const candidates = [];
  for (const key of ['path', 'Path', 'file_path', 'filePath', 'targetFile', 'TargetFile', 'absolutePath', 'AbsolutePath']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      candidates.push(args[key].trim());
    }
  }
  for (const listKey of ['edits', 'files', 'changes', 'replacements', 'operations']) {
    const arr = args[listKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr.slice(0, 50)) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim());
      } else if (item && typeof item === 'object') {
        candidates.push(...extractTargetPathsFromArgs(item, depth + 1));
      }
    }
  }
  return candidates;
}

function areAllProseDocPaths(paths, cwd = process.cwd()) {
  return paths.length > 0 && paths.every((p) => isProseDocPath(p, cwd));
}

export function createHookController(ctx, service) {
  const turnStates = new Map();

  function getSessionKey(agent) {
    return String(agent?.session?.id || agent?.id || '');
  }

  function isSubagent(agent) {
    return Boolean(agent?.parent || agent?.isSubagent);
  }

  function isHooksDisabled() {
    return Boolean(service.isNested) || process.env.MODEL_SCHEDULER_DISABLE_HOOKS === '1';
  }

  function onPreStep(payload) {
    if (isHooksDisabled()) return;
    if (service.store.config?.routing?.workflowEnabled === false) return;
    if (service.shouldYieldToAgentTeam?.(payload?.agent)) return;
    const key = getSessionKey(payload?.agent);
    if (!key) return;
    const text = extractTextFromMessages(payload?.messages);
    const config = service.store.config;
    const prev = turnStates.get(key);
    const isNewTurn = !prev || prev.turn !== payload.turn;
    turnStates.set(key, {
      turn: payload.turn,
      triggerMatched: text ? detectTriggerHit(text, config.triggers) : Boolean(prev?.triggerMatched && !isNewTurn),
      optedOut: text ? detectUserOptOut(text) : Boolean(prev?.optedOut && !isNewTurn),
      implementedInTurn: isNewTurn ? false : Boolean(prev?.implementedInTurn),
      subagent: isSubagent(payload?.agent),
    });
  }

  function evaluatePreExecute(exec) {
    if (isHooksDisabled()) return { kind: 'allow' };
    if (service.store.config?.routing?.workflowEnabled === false) return { kind: 'allow' };
    if (service.shouldYieldToAgentTeam?.(exec?.agent)) return { kind: 'allow' };
    const toolName = String(exec?.name || '');
    const key = getSessionKey(exec?.agent);
    const state = key ? turnStates.get(key) : null;
    if (state?.subagent || isSubagent(exec?.agent)) return { kind: 'allow' };

    const config = service.store.config;
    const triggerMode = config.triggerMode === 'global' ? 'global' : 'keywords';

    // Global takeover gate for direct source-file edits prior to Stage 3 completion
    if (triggerMode === 'global' && !state?.optedOut && WRITE_TOOL_NAMES.has(toolName)) {
      if (state?.implementedInTurn) return { kind: 'allow' };
      const targetPaths = extractTargetPathsFromArgs(exec?.arguments);
      const cwd =
        (typeof exec?.cwd === 'string' && exec.cwd.trim()) ||
        (typeof exec?.agent?.cwd === 'string' && exec.agent.cwd.trim()) ||
        (typeof exec?.agent?.workspacePath === 'string' && exec.agent.workspacePath.trim()) ||
        process.cwd();
      if (targetPaths.length > 0 && areAllProseDocPaths(targetPaths, cwd)) {
        return { kind: 'allow' };
      }
      const eligibleImpl = countEligibleStageModels(
        config.routing?.implement,
        config.providers,
        { mode: 'parallel', preferCliOnly: true },
      );
      if (eligibleImpl <= 0) return { kind: 'allow' };
      return {
        kind: 'deny',
        reason:
          'Model Scheduler global mode is active. Delegate code changes to `run_code_implement` (Stage 3) after planning before making direct source edits.',
      };
    }

    return { kind: 'allow' };
  }

  function observeToolResult(exec, result) {
    if (isHooksDisabled()) return;
    const isImplDirect = exec?.name === 'run_code_implement';
    const stage = result?.value?.stage || result?.meta?.stage || '';
    const isImplPoll = exec?.name === 'poll_scheduler_run' && stage === 'implement';
    if (!isImplDirect && !isImplPoll) return;
    const key = getSessionKey(exec?.agent);
    if (!key) return;
    const state = turnStates.get(key);
    if (!state) return;
    const isError = Boolean(result?.isError);
    const explicitlyNotOk = result?.value?.ok === false || result?.meta?.ok === false;
    const hasPending =
      (Array.isArray(result?.value?.pendingRunIds) && result.value.pendingRunIds.length > 0) ||
      (Array.isArray(result?.meta?.pendingRunIds) && result.meta.pendingRunIds.length > 0);
    const status = result?.value?.status || result?.meta?.status || '';
    if (!isError && !explicitlyNotOk && !hasPending && status === 'succeeded') {
      state.implementedInTurn = true;
    }
  }

  function onAgentDisposed(payload) {
    const key = getSessionKey(payload?.agent);
    if (key) turnStates.delete(key);
  }

  return {
    turnStates,
    onPreStep,
    evaluatePreExecute,
    observeToolResult,
    onAgentDisposed,
  };
}

export function registerSchedulerHooks(ctx, service) {
  const controller = createHookController(ctx, service);

  ctx.on('agent/pre-step', async (payload, next) => {
    controller.onPreStep(payload);
    return next();
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = controller.evaluatePreExecute(exec);
    if (decision.kind === 'deny') return decision;
    return next();
  });

  ctx.on('tools/result', (exec, result) => {
    controller.observeToolResult(exec, result);
  });

  ctx.on('agent/disposed', (payload) => {
    controller.onAgentDisposed(payload);
  });

  return controller;
}
