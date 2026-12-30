#!/usr/bin/env node
/**
 * Official OpenAI Codex lifecycle hook handler (`scripts/hook.mjs`).
 * Supports:
 *   - SessionStart: concise trigger / global mode / Colab preset context
 *   - UserPromptSubmit: per-session opt-out detection & turn reset
 *   - PreToolUse (apply_patch / Edit / Write): global-mode source-write gate (allows prose docs)
 *   - PostToolUse (run_code_implement): unlocks direct edits for Stage 4 refinements
 *
 * Strictly zero external deps, fail-open on unexpected errors, and instant no-op
 * under MODEL_SCHEDULER_DEPTH >= 1 or MODEL_SCHEDULER_DISABLE_HOOKS=1.
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSameEntryPath } from '#core/runners/base.mjs';
import { detectUserOptOut, isProseDocPath, isStrippedRunResultFailureText } from '#core/triggers-core.mjs';
import { countEligibleStageModels, resolveHostDataSurface } from '#codex/store.mjs';
import { buildSessionHookContext } from '#codex/triggers.mjs';

export { detectUserOptOut, isProseDocPath };

const MAX_HOOK_SESSIONS = 50;
const FORBIDDEN_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CODEX_IMPLEMENT_TOOL_RE =
  /^(?:run_code_implement|mcp__[A-Za-z0-9_-]*model[-_]scheduler[A-Za-z0-9_-]*__run_code_implement)$/u;
const CODEX_POLL_TOOL_RE =
  /^(?:poll_scheduler_run|mcp__[A-Za-z0-9_-]*model[-_]scheduler[A-Za-z0-9_-]*__poll_scheduler_run)$/u;

function isSafeSessionKey(key) {
  return Boolean(key) && !FORBIDDEN_SESSION_KEYS.has(key);
}

function createSafeStateMap(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (isSafeSessionKey(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = v;
    }
  }
  return out;
}

function readStdinJson(timeoutMs = 1500) {
  return new Promise((resolveStdin) => {
    const chunks = [];
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStdin(val);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return done(null);
      try {
        done(JSON.parse(raw));
      } catch {
        done(null);
      }
    });
    process.stdin.on('error', () => done(null));
  });
}

async function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function renameWithRetry(src, dest, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 35 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function writeHookState(statePath, state) {
  const safe = createSafeStateMap(state);
  const entries = Object.entries(safe).slice(-MAX_HOOK_SESSIONS);
  const pruned = Object.create(null);
  for (const [k, v] of entries) {
    pruned[k] = v;
  }
  const dir = dirname(statePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmp, JSON.stringify(pruned), { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(tmp, statePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function extractPatchTargets(toolInput = {}) {
  const paths = [];
  if (typeof toolInput === 'string') {
    const re = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(.+)$/gmu;
    let m;
    while ((m = re.exec(toolInput)) !== null) {
      const p = String(m[1] || '').trim();
      if (p) paths.push(p);
    }
    return [...new Set(paths)];
  }
  if (typeof toolInput?.file_path === 'string' && toolInput.file_path.trim()) {
    paths.push(toolInput.file_path.trim());
  }
  if (typeof toolInput?.path === 'string' && toolInput.path.trim()) {
    paths.push(toolInput.path.trim());
  }
  for (const field of ['command', 'input', 'patch']) {
    const body = typeof toolInput?.[field] === 'string' ? toolInput[field] : '';
    if (!body) continue;
    const re = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(.+)$/gmu;
    let m;
    while ((m = re.exec(body)) !== null) {
      const p = String(m[1] || '').trim();
      if (p) paths.push(p);
    }
  }
  return [...new Set(paths)];
}

function extractResponseText(resp) {
  if (typeof resp === 'string') return resp;
  if (!resp || typeof resp !== 'object') return '';
  if (typeof resp.content === 'string') return resp.content;
  if (Array.isArray(resp.content)) {
    const parts = [];
    for (const item of resp.content) {
      if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
    return parts.join('\n');
  }
  if (typeof resp.text === 'string') return resp.text;
  return '';
}

export function isToolResponseSuccess(resp, { isPoll = false } = {}) {
  if (!resp) return false;
  if (typeof resp === 'object') {
    if (resp.isError === true) return false;
    const meta = resp.structuredContent && typeof resp.structuredContent === 'object'
      ? resp.structuredContent
      : resp;
    const hasStructured =
      meta !== resp ||
      (meta && typeof meta === 'object' && (Object.hasOwn(meta, 'status') || Object.hasOwn(meta, 'ok')));
    if (hasStructured && meta && typeof meta === 'object') {
      const status = String(meta.status ?? '').trim().toLowerCase();
      if (meta.ok === false || (status && status !== 'succeeded')) return false;
      if (status === 'succeeded') {
        return isPoll ? String(meta.stage || '').trim().toLowerCase() === 'implement' : true;
      }
      // Fall through when host attached empty/telemetry metadata without `status`.
    }
  }
  const text = extractResponseText(resp).trim();
  if (!text) return false;
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return isToolResponseSuccess(parsed, { isPoll });
      }
    } catch {
      // plain text containing braces is not a structured envelope
    }
  }
  if (isStrippedRunResultFailureText(text)) {
    return false;
  }
  const firstLine = text.split(/\r?\n/u, 1)[0] || '';
  return (
    /^\[Model Scheduler Stage 3 Implementation\][^\n]*\bstatus=succeeded\b/u.test(firstLine) ||
    /^\[Model Scheduler\b[^\n]*\bstage=implement\b[^\n]*\bstatus=succeeded\b/iu.test(firstLine)
  );
}

export async function handleCodexHookEvent(payload, { env = process.env } = {}) {
  if (Number(env.MODEL_SCHEDULER_DEPTH || 0) >= 1 || env.MODEL_SCHEDULER_DISABLE_HOOKS === '1') {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  const eventName = String(payload.hook_event_name || '').trim();
  const sessionId = String(payload.session_id || '').trim();
  const { canonicalDataDir } = resolveHostDataSurface('', { env });
  const configPath = join(canonicalDataDir, 'config.json');
  const statePath = join(canonicalDataDir, '.hook-state.json');

  const config = await readJsonSafe(configPath, null);
  if (!config || typeof config !== 'object') return null;

  if (config.routing?.workflowEnabled === false && eventName !== 'PostToolUse') {
    return null;
  }

  if (eventName === 'SessionStart') {
    const selfDir = dirname(fileURLToPath(import.meta.url));
    const pluginRoot = String(env.PLUGIN_ROOT || env.CLAUDE_PLUGIN_ROOT || '').trim();
    const scriptsDir = pluginRoot ? join(pluginRoot, 'scripts') : selfDir;
    const driveCandidate = join(scriptsDir, 'colab-drive-upload.mjs');
    const createCandidate = join(scriptsDir, 'colab-create-runtime.mjs');
    const additionalContext = buildSessionHookContext(config, {
      driveUploadScript: pluginRoot || existsSync(driveCandidate) ? driveCandidate : resolve(selfDir, '..', 'scripts', 'colab-drive-upload.mjs'),
      createRuntimeScript: pluginRoot || existsSync(createCandidate) ? createCandidate : resolve(selfDir, '..', 'scripts', 'colab-create-runtime.mjs'),
    });
    if (!additionalContext) return null;
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  }

  if (eventName === 'UserPromptSubmit') {
    if (!isSafeSessionKey(sessionId)) return null;
    const state = createSafeStateMap(await readJsonSafe(statePath, null));
    const prompt = String(payload.prompt || '');
    state[sessionId] = {
      optedOut: detectUserOptOut(prompt),
      implementedInTurn: false,
      updatedAt: Date.now(),
    };
    await writeHookState(statePath, state).catch(() => {});
    return null;
  }

  if (eventName === 'PostToolUse') {
    const toolName = String(payload.tool_name || '');
    const isImpl = CODEX_IMPLEMENT_TOOL_RE.test(toolName);
    const isPoll = CODEX_POLL_TOOL_RE.test(toolName);
    if (isSafeSessionKey(sessionId) && (isImpl || isPoll)) {
      if (isToolResponseSuccess(payload.tool_response, { isPoll })) {
        const state = createSafeStateMap(await readJsonSafe(statePath, null));
        const prev = state[sessionId] || { optedOut: false };
        state[sessionId] = {
          ...prev,
          implementedInTurn: true,
          updatedAt: Date.now(),
        };
        await writeHookState(statePath, state).catch(() => {});
      }
    }
    return null;
  }

  if (eventName === 'PreToolUse') {
    if (config.triggerMode !== 'global') return null;
    const toolName = String(payload.tool_name || '');
    if (!['apply_patch', 'Edit', 'Write'].includes(toolName)) return null;

    const state = isSafeSessionKey(sessionId)
      ? createSafeStateMap(await readJsonSafe(statePath, null))
      : Object.create(null);
    const s = isSafeSessionKey(sessionId) ? state[sessionId] : null;
    if (s?.optedOut || s?.implementedInTurn) return null;

    const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : process.cwd();
    const targets = extractPatchTargets(payload.tool_input);
    if (targets.length > 0 && targets.every((p) => isProseDocPath(p, cwd))) {
      return null;
    }

    const eligibleImpl = countEligibleStageModels(
      config.routing?.implement,
      config.providers,
      { mode: 'parallel', preferCliOnly: true },
    );
    if (eligibleImpl <= 0) return null;

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Model Scheduler global mode is active. Delegate code changes to `run_code_implement` (Stage 3) after planning before applying direct source edits.',
      },
    };
  }

  return null;
}

async function main() {
  const payload = await readStdinJson();
  const output = await handleCodexHookEvent(payload).catch(() => null);
  if (output) {
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  await main();
}
