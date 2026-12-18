/**
 * Core priority-based routing & failover orchestrator for Model_Scheduler.
 * Features:
 *   - Hard recursion depth guard (MODEL_SCHEDULER_DEPTH >= 1)
 *   - Per-stage ordered provider queue with one-shot preferredProvider override
 *   - Antigravity `agy usage --json` pre-flight reserve threshold gate
 *   - Precise failure classification & cooldown / key failover
 *   - Phase 3 read-only Git baseline & cross-provider handoff context injection
 *   - Active run tracking & clean cancellation (kills full Windows process tree)
 */

import { randomUUID } from 'node:crypto';

import { evaluateAgyQuotaGate } from './agy-quota.mjs';
import { classifyFailure, FAILURE_KINDS } from './failures.mjs';
import {
  buildHandoffPromptSection,
  captureGitBaseline,
  computeGitChangesSinceBaseline,
} from './git-handoff.mjs';
import {
  getAlternatePackyEndpoint,
  getPackyGroupCompliance,
  isPackyCodeProvider,
} from './packycode.mjs';
import { safeShortMessage } from './redactor.mjs';
import { getEffectiveBaseUrl } from './store.mjs';
import { runAgyTask } from './runners/agy-runner.mjs';
import { runClaudeTask } from './runners/claude-runner.mjs';
import { runCodexTask } from './runners/codex-runner.mjs';
import { runDshTask } from './runners/dsh-runner.mjs';
import { runHttpTask } from './runners/http-runner.mjs';
import { runOpencodeTask } from './runners/opencode-runner.mjs';

export function getPreferredCliCandidates(provider, model = '') {
  if (!provider) return ['codex'];
  if (provider.kind === 'subscription') {
    return [provider.cli === 'opencode' ? 'opencode' : 'agy'];
  }
  if (provider.wireApi === 'anthropic') {
    return ['claude'];
  }
  const modelLower = String(model || provider.defaultModel || '').toLowerCase();
  const provHint = `${provider.templateId || ''} ${provider.name || ''}`.toLowerCase();
  if (modelLower.includes('deepseek') || provHint.includes('deepseek')) {
    return ['dsh', 'codex'];
  }
  return ['codex'];
}

export async function resolveRuntimeRunner({ provider, slot, stage, cliManager, hasApiKey = false }) {
  // 1. Official subscription providers: Antigravity always uses agy CLI;
  //    OpenCode Go prefers opencode CLI, or falls back to direct HTTP in plan stage if personal API key is configured.
  if (provider.kind === 'subscription') {
    const cliId = provider.cli === 'opencode' ? 'opencode' : 'agy';
    const cliInfo = await cliManager.resolveExecutable(cliId);
    if (!cliInfo) {
      if (cliId === 'opencode' && stage === 'plan' && hasApiKey) {
        return { ok: true, runnerId: 'http', executable: null, error: '' };
      }
      return {
        ok: false,
        runnerId: cliId,
        executable: null,
        error: `Official CLI "${cliId}" is not installed. Install it in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: cliId, executable: cliInfo.executable, error: '' };
  }

  const requested = String(slot?.runner || 'auto').trim();
  const packyCompliance = getPackyGroupCompliance(provider);

  // 1b. PackyCode compliance guard (P0): restricted groups (`cc`, `codex`, `codex-sale`)
  //     strictly forbid third-party / direct HTTP clients to prevent PackyAPI environment-check bans.
  if (packyCompliance.restricted) {
    const reqCli = packyCompliance.requiredCli;
    if (requested === 'http' || (requested !== 'auto' && requested !== '' && requested !== reqCli)) {
      return {
        ok: false,
        runnerId: reqCli,
        executable: null,
        error: `PackyCode "${packyCompliance.group}" group forbids third-party / direct HTTP access to prevent account ban. Use official "${reqCli}" CLI directly (or switch to a third-party-allowed group like cc-sale / azure-officially).`,
      };
    }
    const cliInfo = await cliManager.resolveExecutable(reqCli);
    if (!cliInfo) {
      return {
        ok: false,
        runnerId: reqCli,
        executable: null,
        error: `PackyCode "${packyCompliance.group}" group requires official "${reqCli}" CLI directly (direct HTTP fallback is blocked for account safety). Install "${reqCli}" in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: reqCli, executable: cliInfo.executable, error: '' };
  }

  // 2. Explicit pure HTTP API direct mode
  if (requested === 'http') {
    if (stage === 'implement') {
      return {
        ok: false,
        runnerId: 'http',
        executable: null,
        error: 'Direct HTTP API cannot edit local files during Implementation. Switch this node to Auto or a CLI runner.',
      };
    }
    return { ok: true, runnerId: 'http', executable: null, error: '' };
  }

  // 3. Explicit CLI override on this slot (or legacy provider.cli if non-auto)
  if (requested !== 'auto' && requested !== '') {
    const cliInfo = await cliManager.resolveExecutable(requested);
    if (!cliInfo) {
      return {
        ok: false,
        runnerId: requested,
        executable: null,
        error: `Official CLI "${requested}" is not installed. Install it in CLI Tools.`,
      };
    }
    return { ok: true, runnerId: requested, executable: cliInfo.executable, error: '' };
  }

  // 4. Dynamic runtime resolution (Auto): pick best installed compatible CLI,
  //    or seamlessly fall back to pure HTTP direct API in Detail Planning!
  //    Note: Codex CLI v0.178+ strictly speaks OpenAI Responses API (`wire_api = "responses"`),
  //    so for non-OpenAI models configured on `wireApi === "chat"` during read-only planning,
  //    prefer direct HTTP (`chat/completions`) instead of failing on `/responses`.
  const candidates = getPreferredCliCandidates(provider, slot?.model);
  const effModelLower = String(slot?.model || provider.defaultModel || '').toLowerCase();
  const isResponsesCompatibleModel = /^(?:gpt-|o[134](?:-|$)|codex)/iu.test(effModelLower);
  if (
    stage === 'plan' &&
    provider.wireApi === 'chat' &&
    candidates.length === 1 &&
    candidates[0] === 'codex' &&
    effModelLower &&
    !isResponsesCompatibleModel
  ) {
    return { ok: true, runnerId: 'http', executable: null, error: '' };
  }

  for (const cliId of candidates) {
    const cliInfo = await cliManager.resolveExecutable(cliId);
    if (cliInfo) {
      return { ok: true, runnerId: cliId, executable: cliInfo.executable, error: '' };
    }
  }

  if (stage === 'plan') {
    return { ok: true, runnerId: 'http', executable: null, error: '' };
  }

  return {
    ok: false,
    runnerId: candidates[0],
    executable: null,
    error: `No compatible local CLI (${candidates.join(' / ')}) is installed for workspace implementation. Install it in CLI Tools.`,
  };
}

export class ModelRouter {
  constructor({ store, cliManager, agyQuotaCache, logger = null, customRunners = null }) {
    this.store = store;
    this.cliManager = cliManager;
    this.agyQuotaCache = agyQuotaCache;
    this.logger = logger;
    this.runners = customRunners || {
      agy: runAgyTask,
      codex: runCodexTask,
      opencode: runOpencodeTask,
      dsh: runDshTask,
      claude: runClaudeTask,
      http: runHttpTask,
    };
    this.activeRun = null; // { id, stage, providerId, model, startedAt, startedAtMs, controller, promise }
    this.completedRuns = new Map(); // runId -> full result (LRU capped at 10 for async polling)
  }

  _rememberCompletedRun(runId, result) {
    this.completedRuns.set(runId, result);
    while (this.completedRuns.size > 10) {
      const oldestKey = this.completedRuns.keys().next().value;
      this.completedRuns.delete(oldestKey);
    }
  }

  getCompletedRun(runId) {
    return this.completedRuns.get(runId) || null;
  }

  getActiveRunSummary() {
    if (!this.activeRun) return null;
    return {
      id: this.activeRun.id,
      stage: this.activeRun.stage,
      providerId: this.activeRun.providerId,
      model: this.activeRun.model,
      startedAt: this.activeRun.startedAt,
      elapsedMs: Date.now() - this.activeRun.startedAtMs,
    };
  }

  cancelActiveRun() {
    if (!this.activeRun) return { cancelled: false, message: 'No active run.' };
    const id = this.activeRun.id;
    this.activeRun.controller.abort();
    this.logger?.warn('model', 'run.cancel', `Run ${id} abort requested by user`, {
      runId: id,
      stage: this.activeRun.stage,
      providerId: this.activeRun.providerId,
      model: this.activeRun.model,
    });
    return { cancelled: true, runId: id, message: `Abort signal sent to run ${id}.` };
  }

  _buildCandidateQueue(stage, preferredProvider = '') {
    const config = this.store.config;
    const baseQueue = (config.routing[stage] || []).filter((slot) => {
      if (!slot.enabled) return false;
      const provider = config.providers[slot.providerId];
      return Boolean(provider && provider.enabled);
    });

    if (!preferredProvider || !preferredProvider.trim()) {
      return baseQueue;
    }

    const pref = preferredProvider.trim().toLowerCase();
    // Match exact slot id, provider id, or partial label/model match
    const preferred = [];
    const rest = [];
    for (const slot of baseQueue) {
      if (
        slot.id.toLowerCase() === pref ||
        slot.providerId.toLowerCase() === pref ||
        slot.label.toLowerCase().includes(pref) ||
        slot.model.toLowerCase().includes(pref)
      ) {
        preferred.push(slot);
      } else {
        rest.push(slot);
      }
    }

    // If user requested a valid enabled provider not currently in queue, prepend a transient slot
    if (preferred.length === 0 && config.providers[pref]?.enabled) {
      const p = config.providers[pref];
      preferred.push({
        id: `override-${pref}`,
        providerId: pref,
        model: p.defaultModel,
        label: `${p.name} (临时指定)`,
        enabled: true,
        quotaGroup: p.quotaGroupOverride || '',
      });
    }

    return [...preferred, ...rest];
  }

  /**
   * Start a run in the background (decoupled from any single MCP request timeout)
   * and return `{ ok: true, runId }` immediately so callers can await it via `waitForRun()`
   * or poll across multiple MCP tool calls without losing progress at the 3-minute MCP limit.
   */
  startRun({ stage, prompt, workspacePath = '', preferredProvider = '' }) {
    const depth = Number(process.env.MODEL_SCHEDULER_DEPTH || 0);
    if (depth >= 1) {
      return {
        ok: false,
        status: 'blocked_recursion',
        error: `Recursive scheduling blocked (MODEL_SCHEDULER_DEPTH=${depth}). Execute this stage directly instead of re-invoking Model_Scheduler.`,
        attempts: [],
      };
    }

    if (this.activeRun) {
      return {
        ok: false,
        status: 'busy',
        runId: this.activeRun.id,
        error: `Another task (${this.activeRun.id}, stage=${this.activeRun.stage}) is already running. Poll it with poll_scheduler_run or cancel it in the Runs tab.`,
        attempts: [],
      };
    }

    const queue = this._buildCandidateQueue(stage, preferredProvider);
    if (queue.length === 0) {
      const runId = `run-${randomUUID().slice(0, 8)}`;
      this.logger?.warn('model', 'run.no_providers', `No enabled providers in ${stage} queue`, {
        runId,
        stage,
        preferredProvider: preferredProvider || '',
      });
      return {
        ok: false,
        status: 'no_providers',
        error: `No enabled providers configured in the "${stage}" routing queue. Open Model_Scheduler console to configure providers.`,
        attempts: [],
      };
    }

    const runId = `run-${randomUUID().slice(0, 8)}`;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const controller = new AbortController();

    const active = {
      id: runId,
      stage,
      providerId: queue[0].providerId,
      model: queue[0].model,
      startedAt,
      startedAtMs,
      controller,
      promise: null,
    };
    this.activeRun = active;

    active.promise = this._runQueue({
      runId,
      stage,
      prompt,
      workspacePath,
      preferredProvider,
      queue,
      startedAt,
      startedAtMs,
      controller,
    })
      .then((result) => {
        this._rememberCompletedRun(runId, result);
        return result;
      })
      .catch((err) => {
        const fallback = {
          ok: false,
          runId,
          status: 'failed',
          stage,
          winnerProviderId: null,
          winnerLabel: null,
          winnerModel: null,
          output: '',
          usage: null,
          git: null,
          durationMs: Date.now() - startedAtMs,
          attempts: [],
          error: err?.message || String(err),
        };
        this._rememberCompletedRun(runId, fallback);
        return fallback;
      })
      .finally(() => {
        if (this.activeRun === active) {
          this.activeRun = null;
        }
      });

    return { ok: true, runId };
  }

  /**
   * Wait up to `waitMs` (0 = wait until completion) for an active or recently completed run.
   * When `waitMs > 0` (resumable async mode), both timer expiry and host request-signal abort
   * cleanly detach WITHOUT killing the background run (preventing short-timeout MCP hosts from
   * terminating long tasks; explicit user cancellation uses `cancelActiveRun()`).
   * When `waitMs === 0` (direct blocking `execute()`), `signal` forwards abort to the run.
   */
  async waitForRun(runId, { waitMs = 0, signal = null, onProgress = null } = {}) {
    const completed = this.completedRuns.get(runId);
    if (completed) {
      return { done: true, result: completed };
    }
    const active = this.activeRun;
    if (!active || active.id !== runId) {
      return { done: true, notFound: true, result: null };
    }

    const resumable = waitMs > 0;
    let resolveDetach = null;
    const onExternalAbort = () => {
      if (resumable) {
        // Detach this poll cleanly without aborting the background run
        resolveDetach?.({
          done: false,
          runId,
          detachedBySignal: true,
          summary: this.getActiveRunSummary(),
        });
        return;
      }
      if (!active.controller.signal.aborted) {
        this.logger?.warn('model', 'run.host_aborted', `Run ${runId} aborted by MCP host signal`, {
          runId,
          stage: active.stage,
        });
        active.controller.abort();
      }
    };
    if (signal) {
      if (signal.aborted) {
        if (resumable) {
          return { done: false, runId, detachedBySignal: true, summary: this.getActiveRunSummary() };
        }
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let progressTimer = null;
    if (typeof onProgress === 'function') {
      let tick = 0;
      progressTimer = setInterval(() => {
        tick++;
        const cur = this.activeRun;
        onProgress({
          progress: tick,
          message: cur
            ? `${cur.stage} via ${cur.providerId}/${cur.model || 'default'} (${Math.round((Date.now() - cur.startedAtMs) / 1000)}s)`
            : `${active.stage} (${Math.round((Date.now() - active.startedAtMs) / 1000)}s)`,
        });
      }, 15_000);
      progressTimer.unref?.();
    }

    let waitTimer = null;
    try {
      if (resumable) {
        const raced = await Promise.race([
          active.promise.then((result) => ({ done: true, result })),
          new Promise((resolveWait) => {
            resolveDetach = resolveWait;
            waitTimer = setTimeout(() => {
              resolveWait({
                done: false,
                runId,
                summary: this.getActiveRunSummary(),
              });
            }, waitMs);
            waitTimer.unref?.();
          }),
        ]);
        return raced;
      }
      const result = await active.promise;
      return { done: true, result };
    } finally {
      resolveDetach = null;
      if (waitTimer) clearTimeout(waitTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }
  }

  async execute({ stage, prompt, workspacePath = '', preferredProvider = '', signal = null, onProgress = null }) {
    const started = this.startRun({ stage, prompt, workspacePath, preferredProvider });
    if (!started.ok) return started;
    const waited = await this.waitForRun(started.runId, { waitMs: 0, signal, onProgress });
    return waited.result;
  }

  async _runQueue({ runId, stage, prompt, workspacePath, preferredProvider, queue, startedAt, startedAtMs, controller }) {
    const attempts = [];
    const failover = this.store.config.failover;
    const secrets = this.store.getAllSecretValues();

    this.logger?.info('model', 'run.start', `Start ${stage} run (${queue.length} candidates)`, {
      runId,
      stage,
      queueSize: queue.length,
      preferredProvider: preferredProvider || '',
      hasWorkspace: Boolean(workspacePath),
    });

    const gitBaseline = stage === 'implement' && workspacePath ? await captureGitBaseline(workspacePath) : null;

    let winner = null;
    let finalOutput = '';
    let finalUsage = null;
    let finalError = '';
    let finalStatus = 'failed';
    let providerSwitches = 0;

    try {
      for (const slot of queue) {
        if (controller.signal.aborted) {
          finalStatus = 'aborted';
          finalError = 'Task aborted by user.';
          break;
        }
        if (providerSwitches >= failover.maxProviderSwitches) {
          finalError = `Reached maximum provider switches (${failover.maxProviderSwitches}).`;
          break;
        }

        const provider = this.store.config.providers[slot.providerId];
        const cooldownKey = `${slot.providerId}:${slot.quotaGroup || slot.model}`;
        const activeCooldown = this.store.getProviderCooldown(cooldownKey);
        if (activeCooldown) {
          this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId} (${slot.model}): cooling down`, {
            runId,
            providerId: slot.providerId,
            model: slot.model,
            reason: activeCooldown.reason || activeCooldown.status,
          });
          attempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            outcome: 'skipped',
            failureKind: activeCooldown.status,
            durationMs: 0,
            error: `Cooling down (${activeCooldown.reason || activeCooldown.status})`,
          });
          continue;
        }

        // Dynamically resolve execution engine at runtime (Auto / Direct HTTP / Official CLI)
        const opencodeHasKey =
          provider.cli === 'opencode' && this.store.selectCandidateKeys(slot.providerId).length > 0;
        const resolved = await resolveRuntimeRunner({
          provider,
          slot,
          stage,
          cliManager: this.cliManager,
          hasApiKey: provider.kind === 'payg' || opencodeHasKey,
        });
        if (!resolved.ok) {
          this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId}: ${resolved.error}`, {
            runId,
            providerId: slot.providerId,
            model: slot.model,
            runner: resolved.runnerId,
          });
          attempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            runner: resolved.runnerId,
            outcome: 'skipped',
            failureKind: FAILURE_KINDS.CLI_MISSING,
            durationMs: 0,
            error: resolved.error,
          });
          continue;
        }

        // Pre-flight Antigravity quota gate (`agy usage --json`)
        if (resolved.runnerId === 'agy') {
          const snapshot = await this.agyQuotaCache.getQuota({
            ttlSec: failover.agyUsageCacheSec,
            forceRefresh: false,
          });
          const gate = evaluateAgyQuotaGate(
            snapshot,
            slot.model,
            failover.agyReservePercent,
            slot.quotaGroup || provider.quotaGroupOverride,
          );
          if (!gate.allowed) {
            this.logger?.warn('model', 'run.slot.skip', `Skip ${slot.providerId}: quota gate blocked`, {
              runId,
              providerId: slot.providerId,
              model: slot.model,
              reason: gate.reason,
              resetAt: gate.resetAt || null,
            });
            this.store.setProviderCooldown(cooldownKey, {
              status: 'exhausted',
              resetAt: gate.resetAt,
              cooldownMs: failover.quotaExhaustedCooldownSec * 1000,
              reason: gate.reason,
            });
            attempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: slot.model,
              outcome: 'skipped',
              failureKind: FAILURE_KINDS.QUOTA_EXHAUSTED,
              durationMs: 0,
              error: gate.reason,
            });
            continue;
          }
        }

        // Build candidate key list:
        //   - payg: key ring (ordered / round-robin)
        //   - opencode: if user configured a personal API key, respect its enabled/cooldown state
        //     (do not fall back to unauthenticated CLI login while that key is cooling down);
        //     if zero keys are configured, reuse local CLI login ([null])
        //   - agy: always official CLI OAuth login ([null])
        const opencodeConfiguredCount =
          provider.cli === 'opencode' ? (this.store.secrets.keys[slot.providerId] || []).length : 0;
        const opencodeKeys =
          provider.cli === 'opencode' ? this.store.selectCandidateKeys(slot.providerId).slice(0, 1) : [];
        const candidateKeys =
          provider.kind === 'payg'
            ? this.store.selectCandidateKeys(slot.providerId).slice(0, failover.maxKeyRetriesPerProvider)
            : provider.cli === 'opencode'
              ? opencodeConfiguredCount > 0
                ? opencodeKeys
                : [null]
              : [null];

        if ((provider.kind === 'payg' || (provider.cli === 'opencode' && opencodeConfiguredCount > 0)) && candidateKeys.length === 0) {
          this.logger?.warn('model', 'run.slot.skip', `Skip ${provider.name}: no healthy API keys`, {
            runId,
            providerId: slot.providerId,
            model: slot.model,
          });
          attempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            outcome: 'skipped',
            failureKind: FAILURE_KINDS.AUTH_INVALID,
            durationMs: 0,
            error: `No healthy API key available for ${provider.name} (cooling down or disabled).`,
          });
          continue;
        }

        providerSwitches++;
        let clientErrorFatal = false;

        for (const keyEntry of candidateKeys) {
          if (controller.signal.aborted) {
            finalStatus = 'aborted';
            finalError = 'Task aborted by user.';
            break;
          }

          this.activeRun.providerId = slot.providerId;
          this.activeRun.model = slot.model;

          // Build handoff prompt for Phase 3 failover attempts
          let effectivePrompt = prompt;
          if (stage === 'implement' && attempts.some((a) => a.outcome === 'failed')) {
            const diffSnap = await computeGitChangesSinceBaseline(workspacePath, gitBaseline);
            effectivePrompt = prompt + buildHandoffPromptSection(attempts.filter((a) => a.outcome === 'failed'), diffSnap);
          }

          const effModel = slot.model || provider.defaultModel;
          const keyLabel = keyEntry ? `${keyEntry.label} (***${keyEntry.secret.slice(-4)})` : 'CLI Login';
          const primaryBaseUrl = getEffectiveBaseUrl(provider);
          let activeBaseUrl = primaryBaseUrl;
          let sameKeyPoolRetries = 0;
          let triedAlternateEndpoint = false;
          const MAX_POOL_TRANSIENT_RETRIES = 2;

          let res;
          let failure;
          while (true) {
            if (controller.signal.aborted) {
              res = { ok: false, aborted: true, error: 'Task aborted by user.', durationMs: 0, stdout: '', stderr: '' };
              break;
            }
            this.logger?.info('model', 'run.attempt.start', `Invoke ${provider.name} / ${effModel || '(default)'} via ${resolved.runnerId}`, {
              runId,
              stage,
              providerId: slot.providerId,
              model: effModel,
              runner: resolved.runnerId,
              keyMasked: keyLabel,
              wireApi: provider.wireApi,
              endpointSwitched: triedAlternateEndpoint || undefined,
              poolRetry: sameKeyPoolRetries || undefined,
            });

            const runner = this.runners[resolved.runnerId] || this.runners[slot.providerId];
            res = await runner({
              executable: resolved.executable,
              prompt: effectivePrompt,
              model: effModel,
              baseUrl: activeBaseUrl,
              wireApi: provider.wireApi,
              apiKey: keyEntry?.secret || '',
              workspacePath,
              dataDir: this.store.dataDir || '',
              stage,
              sandbox: stage === 'plan' ? provider.planSandbox : provider.implementSandbox,
              disableGitInstructions: provider.disableGitInstructions !== false,
              disable1mContext: Boolean(provider.disable1mContext),
              timeoutSec: provider.timeoutSec,
              signal: controller.signal,
              secrets,
            });

            if (res.ok) break;

            failure = classifyFailure(
              {
                status: res.status,
                headers: res.headers,
                stderr: res.stderr,
                stdout: res.stdout,
                message: res.error,
                timedOut: res.timedOut,
                aborted: res.aborted || controller.signal.aborted,
                secrets,
              },
              {
                rateLimitCooldownSec: failover.rateLimitCooldownSec,
                networkCooldownSec: failover.networkCooldownSec,
                quotaExhaustedCooldownSec: failover.quotaExhaustedCooldownSec,
              },
            );

            // PackyCode upstream account-pool transient 403 (`usage_not_included`):
            // retry the same key briefly without marking it invalid.
            if (failure.sameKeyRetry && sameKeyPoolRetries < MAX_POOL_TRANSIENT_RETRIES && !controller.signal.aborted) {
              sameKeyPoolRetries++;
              this.logger?.warn(
                'model',
                'run.attempt.pool_retry',
                `Transient upstream pool 403 on ${provider.name}; retrying same key (${sameKeyPoolRetries}/${MAX_POOL_TRANSIENT_RETRIES})`,
                { runId, providerId: slot.providerId, model: effModel, retry: sameKeyPoolRetries },
              );
              await new Promise((resolveDelay) => {
                const onAbort = () => {
                  clearTimeout(t);
                  resolveDelay();
                };
                const t = setTimeout(() => {
                  controller.signal.removeEventListener('abort', onAbort);
                  resolveDelay();
                }, 1000);
                controller.signal.addEventListener('abort', onAbort, { once: true });
              });
              continue;
            }

            // PackyCode dual official endpoint failover (`cf.api.fan` <-> `slb-v1.api.fan`) on transient network errors
            if (
              !triedAlternateEndpoint &&
              failure.kind === FAILURE_KINDS.TRANSIENT_NETWORK &&
              provider.endpointFailover !== false &&
              isPackyCodeProvider(provider, activeBaseUrl) &&
              !controller.signal.aborted
            ) {
              const altUrl = getAlternatePackyEndpoint(activeBaseUrl);
              if (altUrl && altUrl !== activeBaseUrl) {
                triedAlternateEndpoint = true;
                activeBaseUrl = altUrl;
                this.logger?.warn(
                  'model',
                  'run.attempt.endpoint_failover',
                  `Network error on ${provider.name}; switching to alternate PackyCode endpoint`,
                  { runId, providerId: slot.providerId, model: effModel, alternateEndpoint: altUrl },
                );
                continue;
              }
            }

            break;
          }

          if (res.ok) {
            this.logger?.info('model', 'run.attempt.succeeded', `Succeeded ${provider.name} / ${effModel || '(default)'} in ${res.durationMs}ms`, {
              runId,
              stage,
              providerId: slot.providerId,
              model: effModel,
              runner: resolved.runnerId,
              durationMs: res.durationMs,
              usage: res.usage || null,
            });
            if (keyEntry) {
              await this.store.recordKeyOutcome(slot.providerId, keyEntry.id, {
                ok: true,
                latencyMs: res.durationMs,
              });
            }
            this.store.clearProviderCooldown(cooldownKey);
            attempts.push({
              slotId: slot.id,
              providerId: slot.providerId,
              label: slot.label,
              model: slot.model,
              runner: resolved.runnerId,
              keyMasked: keyEntry ? `${keyEntry.label} (***${keyEntry.secret.slice(-4)})` : 'CLI Login',
              outcome: 'succeeded',
              failureKind: null,
              durationMs: res.durationMs,
              exitCode: res.exitCode ?? 0,
              error: '',
            });
            winner = slot;
            finalOutput = res.output;
            finalUsage = res.usage;
            finalStatus = 'succeeded';
            finalError = '';
            break;
          }

          // Classify failure precisely (reuse classification from retry loop if already computed)
          if (!failure) {
            failure = classifyFailure(
              {
                status: res.status,
                headers: res.headers,
                stderr: res.stderr,
                stdout: res.stdout,
                message: res.error,
                timedOut: res.timedOut,
                aborted: res.aborted || controller.signal.aborted,
                secrets,
              },
              {
                rateLimitCooldownSec: failover.rateLimitCooldownSec,
                networkCooldownSec: failover.networkCooldownSec,
                quotaExhaustedCooldownSec: failover.quotaExhaustedCooldownSec,
              },
            );
          }

          if (keyEntry) {
            await this.store.recordKeyOutcome(slot.providerId, keyEntry.id, {
              ok: false,
              latencyMs: res.durationMs,
              failure,
            });
          } else if (failure.penalizeKey) {
            this.store.setProviderCooldown(cooldownKey, {
              status: failure.keyStatus || 'cooldown',
              resetAt: failure.resetAt,
              cooldownMs: failure.cooldownMs,
              reason: failure.summary,
            });
          }

          attempts.push({
            slotId: slot.id,
            providerId: slot.providerId,
            label: slot.label,
            model: slot.model,
            runner: resolved.runnerId,
            keyMasked: keyEntry ? `${keyEntry.label} (***${keyEntry.secret.slice(-4)})` : 'CLI Login',
            outcome: 'failed',
            failureKind: failure.kind,
            durationMs: res.durationMs,
            exitCode: res.exitCode ?? null,
            error: safeShortMessage(failure.summary, secrets, 160),
          });

          this.logger?.log(
            failure.retryable ? 'warn' : 'error',
            'model',
            'run.attempt.failed',
            `Failed ${provider.name} / ${effModel || '(default)'} (${failure.kind}): ${safeShortMessage(failure.summary, secrets, 160)}`,
            {
              runId,
              stage,
              providerId: slot.providerId,
              model: effModel,
              runner: resolved.runnerId,
              failureKind: failure.kind,
              exitCode: res.exitCode ?? null,
              status: res.status ?? null,
              durationMs: res.durationMs,
              retryable: Boolean(failure.retryable),
            },
          );

          finalError = failure.summary;

          if (failure.kind === FAILURE_KINDS.ABORTED) {
            finalStatus = 'aborted';
            clientErrorFatal = true;
            break;
          }
          if (failure.skipSlotOnly) {
            // Do not burn other keys on the same provider slot, but allow failover to the next provider slot
            if (failure.kind === FAILURE_KINDS.CLIENT_ERROR) {
              finalStatus = 'client_error';
            }
            break;
          }
          if (!failure.retryable) {
            // Globally fatal client error (e.g. context_length_exceeded): stop immediately
            finalStatus = 'client_error';
            clientErrorFatal = true;
            break;
          }
        }

        if (winner || clientErrorFatal || controller.signal.aborted) break;
      }
    } finally {
      // activeRun cleanup is handled by startRun().finally()
    }

    const gitChanges =
      stage === 'implement' && workspacePath
        ? await computeGitChangesSinceBaseline(workspacePath, gitBaseline)
        : null;

    const durationMs = Date.now() - startedAtMs;
    const runRecord = {
      id: runId,
      stage,
      status: finalStatus,
      startedAt,
      durationMs,
      winnerProviderId: winner?.providerId || null,
      winnerLabel: winner?.label || null,
      winnerModel: winner?.model || null,
      usage: finalUsage,
      preExistingFiles: gitChanges?.preExistingFiles || [],
      changedFiles: gitChanges?.newlyChangedFiles || [],
      attempts,
      error: finalStatus === 'succeeded' ? '' : safeShortMessage(finalError, secrets, 200),
    };

    await this.store.appendRun(runRecord);

    this.logger?.log(
      finalStatus === 'succeeded' ? 'info' : finalStatus === 'aborted' ? 'warn' : 'error',
      'model',
      'run.finish',
      `Finish ${stage} run (${finalStatus}) in ${durationMs}ms`,
      {
        runId,
        stage,
        status: finalStatus,
        winnerProviderId: runRecord.winnerProviderId,
        winnerModel: runRecord.winnerModel,
        attempts: attempts.length,
        changedFiles: runRecord.changedFiles.length,
        durationMs,
        error: runRecord.error || undefined,
      },
    );

    return {
      ok: finalStatus === 'succeeded',
      runId,
      status: finalStatus,
      stage,
      winnerProviderId: winner?.providerId || null,
      winnerLabel: winner?.label || null,
      winnerModel: winner?.model || null,
      output: finalOutput,
      usage: finalUsage,
      git: gitChanges,
      durationMs,
      attempts,
      error: runRecord.error,
    };
  }
}
