/**
 * Native OpenCode v2 hooks for Model Scheduler:
 *   - session.hook("prompt"): capture trigger hit / user opt-out & reset per-turn impl flag
 *   - permission.hook("evaluate"): global-mode source-write gate (respects explicit deny)
 *   - tool.hook("execute.after"): mark implementedInTurn after successful run_code_implement
 *     (or completed poll_scheduler_run for stage === "implement")
 */

import { detectUserOptOut, isProseDocPath, isStrippedRunResultFailureText } from '#core/triggers-core.mjs';
import { countEligibleStageModels } from '#opencode/store.mjs';
import { getActiveTriggerPhrases } from '#opencode/triggers.mjs';

export { detectUserOptOut };

const MAX_SESSION_STATES = 200;

const WRITE_ACTIONS = new Set([
  'edit',
  'write',
  'multi_edit',
  'patch',
  'write_file',
  'edit_file',
]);

export function detectTriggerHit(text, triggers) {
  const lower = String(text ?? '').toLowerCase();
  if (!lower) return false;
  return getActiveTriggerPhrases(triggers).some((phrase) => lower.includes(phrase.toLowerCase()));
}

function areAllProseDocPaths(resources, cwd = process.cwd()) {
  const list = Array.isArray(resources)
    ? resources.map((r) => String(r || '').trim()).filter(Boolean)
    : [];
  return list.length > 0 && list.every((p) => isProseDocPath(p, cwd));
}

function isExecuteResultSuccess(result, { isPoll = false } = {}) {
  if (!result || typeof result !== 'object') return false;
  if (result.isError === true) return false;
  const metaCandidates = [result.structuredContent, result.meta].filter((m) => m && typeof m === 'object');
  if (metaCandidates.length > 0) {
    for (const meta of metaCandidates) {
      const status = String(meta.status ?? '').trim().toLowerCase();
      if (meta.ok === false || (status && status !== 'succeeded')) {
        return false;
      }
    }
    for (const meta of metaCandidates) {
      const status = String(meta.status ?? '').trim().toLowerCase();
      if (status === 'succeeded') {
        return isPoll ? String(meta.stage || '').trim().toLowerCase() === 'implement' : true;
      }
    }
    // Fall through when host attached empty/telemetry metadata without `status`.
  }
  let contentText = '';
  if (typeof result.content === 'string') {
    contentText = result.content.trim();
  } else if (Array.isArray(result.content)) {
    contentText = result.content
      .filter((item) => item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim();
  }
  if (!contentText) return false;
  if (contentText.startsWith('{') && contentText.endsWith('}')) {
    try {
      const parsed = JSON.parse(contentText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const s = String(parsed.status ?? '').trim().toLowerCase();
        if (parsed.ok === false || (s && s !== 'succeeded')) {
          return false;
        }
        if (isPoll) {
          return String(parsed.stage || '').trim().toLowerCase() === 'implement' && s === 'succeeded';
        }
        return s === 'succeeded';
      }
    } catch {
      // plain text containing braces is not a structured envelope
    }
  }
  // Fail closed when a host strips `meta`/`isError`: require positive Stage 3 succeeded header on line 1.
  if (isStrippedRunResultFailureText(contentText)) {
    return false;
  }
  const firstLine = contentText.split(/\r?\n/u, 1)[0] || '';
  return (
    /^\[Model Scheduler Stage 3 Implementation\][^\n]*\bstatus=succeeded\b/u.test(firstLine) ||
    /^\[Model Scheduler\b[^\n]*\bstage=implement\b[^\n]*\bstatus=succeeded\b/iu.test(firstLine)
  );
}

export function createOpencodeHookController(service, { defaultCwd = '' } = {}) {
  const sessionStates = new Map();

  function setSessionState(sessionID, state) {
    if (sessionStates.has(sessionID)) {
      sessionStates.delete(sessionID);
    } else {
      while (sessionStates.size >= MAX_SESSION_STATES) {
        const oldestKey = sessionStates.keys().next().value;
        if (oldestKey === undefined) break;
        sessionStates.delete(oldestKey);
      }
    }
    sessionStates.set(sessionID, state);
  }

  function isDisabled() {
    return Boolean(service.isNested) || process.env.MODEL_SCHEDULER_DISABLE_HOOKS === '1';
  }

  function onPrompt(event) {
    if (isDisabled()) return;
    if (service.store.config?.routing?.workflowEnabled === false) return;
    const sessionID = String(event?.sessionID || '').trim();
    if (!sessionID) return;
    const text = String(event?.prompt?.text || '');
    const config = service.store.config;
    setSessionState(sessionID, {
      triggerMatched: text ? detectTriggerHit(text, config.triggers) : false,
      optedOut: text ? detectUserOptOut(text) : false,
      implementedInTurn: false,
    });
  }

  function onPermissionEvaluate(event) {
    if (isDisabled()) return;
    if (!event || event.effect === 'deny') return;
    const action = String(event.action || '').trim().toLowerCase();
    if (!WRITE_ACTIONS.has(action)) return;

    const config = service.store.config;
    if (config?.routing?.workflowEnabled === false) return;
    if (config?.triggerMode !== 'global') return;

    const sessionID = String(event.sessionID || '').trim();
    const state = sessionID ? sessionStates.get(sessionID) : null;
    if (state?.optedOut || state?.implementedInTurn) return;

    const cwd =
      (typeof event.cwd === 'string' && event.cwd.trim()) ||
      (defaultCwd && String(defaultCwd).trim()) ||
      process.cwd();
    if (areAllProseDocPaths(event.resources, cwd)) return;

    const eligibleImpl = countEligibleStageModels(
      config.routing?.implement,
      config.providers,
      { mode: 'parallel', preferCliOnly: true },
    );
    if (eligibleImpl <= 0) return;

    event.effect = 'deny';
    event.message =
      'Model Scheduler global mode is active. Delegate code changes to `model_scheduler_run_code_implement` (Stage 3) after planning before making direct source edits.';
  }

  function onToolExecuteAfter(event) {
    if (isDisabled()) return;
    const toolName = String(event?.tool || '');
    const isImpl = toolName === 'model_scheduler_run_code_implement' || toolName === 'run_code_implement';
    const isPoll = toolName === 'model_scheduler_poll_scheduler_run' || toolName === 'poll_scheduler_run';
    if (!isImpl && !isPoll) return;
    if (event?.status !== 'completed') return;
    const sessionID = String(event?.sessionID || '').trim();
    if (!sessionID) return;
    const state = sessionStates.get(sessionID) || {
      triggerMatched: true,
      optedOut: false,
      implementedInTurn: false,
    };
    if (isExecuteResultSuccess(event?.result, { isPoll })) {
      state.implementedInTurn = true;
      setSessionState(sessionID, state);
    }
  }

  return {
    sessionStates,
    onPrompt,
    onPermissionEvaluate,
    onToolExecuteAfter,
  };
}

export async function registerOpencodeHooks(ctx, service) {
  const defaultCwd = typeof ctx?.location?.directory === 'string' ? ctx.location.directory : '';
  const controller = createOpencodeHookController(service, { defaultCwd });
  const regs = [];

  if (typeof ctx?.session?.hook === 'function') {
    regs.push(await ctx.session.hook('prompt', (event) => controller.onPrompt(event)));
  }
  if (typeof ctx?.permission?.hook === 'function') {
    regs.push(
      await ctx.permission.hook('evaluate', (event) => controller.onPermissionEvaluate(event)),
    );
  }
  if (typeof ctx?.tool?.hook === 'function') {
    regs.push(
      await ctx.tool.hook('execute.after', (event) => controller.onToolExecuteAfter(event)),
    );
  }

  return async () => {
    controller.sessionStates.clear();
    for (const reg of regs.splice(0)) {
      await reg?.dispose?.();
    }
  };
}
