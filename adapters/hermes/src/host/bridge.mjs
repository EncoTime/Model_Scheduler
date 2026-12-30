/**
 * NDJSON stdio RPC bridge powering the thin Python `hermes_sdk` shell.
 * Multi-profile aware: caches one `{ service, consoleServer }` per resolved `dataDir`.
 *
 * Security & compliance boundaries:
 *   - Exposes ONLY the 5 non-admin business tools to the model (ZERO `app_*` exposure).
 *   - Never reads `~/.hermes/.env` or `~/.hermes/auth.json`.
 *   - Never performs self-updates or fetches GitHub releases (Catalog Rule 3).
 *   - Never opens a browser or blocks in unattended/non-interactive surfaces (Catalog Rule 12).
 *   - Routes all diagnostic logs to stderr so stdout remains pure NDJSON.
 */

import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { openLoopbackUrlInBrowser } from '#core/loopback-console-server.mjs';
import { redactSecrets } from '#core/redactor.mjs';
import {
  isSameEntryPath,
  normalizePathForCompare,
  realpathNativeSync,
  resolveSafeHomedir,
  stripWinExtendedPrefix,
} from '#core/runners/base.mjs';
import {
  detectUserOptOut,
  isProseDocPath,
  isStrippedRunResultFailureText,
} from '#core/triggers-core.mjs';
import { HermesConsoleServer } from '#hermes/host/console-server.mjs';
import { ModelSchedulerHermesService } from '#hermes/host/service.mjs';
import { resolveHostDataSurface } from '#hermes/store-profile.mjs';
import { countEligibleStageModels } from '#hermes/store.mjs';
import { buildHermesSystemPromptInjection } from '#hermes/triggers.mjs';

const WRITE_TOOL_NAMES = new Set(['write_file', 'patch']);
const UNLOCK_TOOL_NAMES = new Set(['run_code_implement', 'poll_scheduler_run']);
const MAX_PATCH_BYTES = 1024 * 1024;
const MAX_SESSIONS = 256;
const MAX_SYMLINK_HOPS = 40;

const INTERACTIVE_SURFACES = new Set(['cli', 'tui', 'gui', 'local', 'terminal', 'desktop']);
const NON_INTERACTIVE_SURFACES = new Set([
  'cron',
  'gateway',
  'headless',
  'telegram',
  'discord',
  'slack',
  'whatsapp',
  'matrix',
  'teams',
  'signal',
  'irc',
  'feishu',
  'webhook',
  'email',
  'dingtalk',
  'mattermost',
  'zulip',
  'bluebubbles',
  'imessage',
  'line',
  'sms',
  'homeassistant',
  'qq',
  'wechat',
]);

function resolveDefaultPluginRoot(env = process.env) {
  const envRoot = String(env?.MODEL_SCHEDULER_PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(envRoot)) {
    return envRoot;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(here, '..');
  if (existsSync(join(candidate, 'scripts')) || existsSync(join(candidate, 'ui'))) {
    return candidate;
  }
  return resolve(here, '..', '..', '..', '..', 'dist', 'hermes');
}

function resolveColabScripts(pluginRoot) {
  const dir = join(pluginRoot, 'scripts');
  const createScript = join(dir, 'colab-create-runtime.mjs');
  const uploadScript = join(dir, 'colab-drive-upload.mjs');
  return {
    createScript: existsSync(createScript) ? createScript : '',
    uploadScript: existsSync(uploadScript) ? uploadScript : '',
  };
}

function extractUserMessageText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .filter((part) => part && typeof part === 'object' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    return raw.text;
  }
  return '';
}

function extractResultText(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if (typeof result.text === 'string') return result.text;
    if (typeof result.output === 'string') return result.output;
    if (Array.isArray(result.content)) return extractUserMessageText(result.content);
  }
  return '';
}

function expandHome(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return s;
  const home = resolveSafeHomedir();
  if (s === '~') return home || s;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return home ? join(home, s.slice(2)) : s;
  }
  return s;
}

export function extractPatchTargets(args = {}) {
  if (!args || typeof args !== 'object') return [];
  const targets = [];
  for (const key of ['path', 'file_path', 'filePath', 'Path', 'target_file', 'TargetFile']) {
    const val = typeof args[key] === 'string' ? args[key].trim() : '';
    if (val) targets.push(val);
  }
  if (typeof args.patch === 'string' && args.patch.trim()) {
    if (Buffer.byteLength(args.patch, 'utf8') <= MAX_PATCH_BYTES) {
      const lines = args.patch.split(/\r?\n/u);
      const isV4aPatch = /^\*\*\*\s*(?:Begin\s+Patch|(?:Update|Add|Delete|Move)\s+File:)/mu.test(args.patch);
      if (isV4aPatch) {
        for (const line of lines) {
          const mMoveFile = /^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)$/u.exec(line);
          if (mMoveFile) {
            if (mMoveFile[1].trim()) targets.push(mMoveFile[1].trim());
            if (mMoveFile[2].trim()) targets.push(mMoveFile[2].trim());
            continue;
          }
          const mFile = /^\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*(.+)$/u.exec(line);
          if (mFile && mFile[1].trim()) {
            targets.push(mFile[1].trim());
            continue;
          }
          const mMoveTo = /^\*\*\*\s*Move\s+to:\s*(.+)$/u.exec(line);
          if (mMoveTo && mMoveTo[1].trim()) {
            targets.push(mMoveTo[1].trim());
          }
        }
      } else {
        // Unified diff: track @@ hunk line counts so content lines like "--- old note" / "+++ counter" are ignored.
        let oldRem = 0;
        let newRem = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (oldRem > 0 || newRem > 0) {
            if (line.startsWith('\\')) continue;
            if (line.startsWith('-')) {
              if (oldRem > 0) oldRem -= 1;
            } else if (line.startsWith('+')) {
              if (newRem > 0) newRem -= 1;
            } else {
              if (oldRem > 0) oldRem -= 1;
              if (newRem > 0) newRem -= 1;
            }
            continue;
          }
          const mHunk = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u.exec(line);
          if (mHunk) {
            oldRem = mHunk[2] === undefined ? 1 : Number(mHunk[2]);
            newRem = mHunk[4] === undefined ? 1 : Number(mHunk[4]);
            continue;
          }
          const stripDiffPrefix = (p) => {
            let s = String(p || '').trim();
            if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
              s = s.slice(1, -1);
            }
            return s.replace(/^[ab][\\/]/u, '').trim();
          };
          const mOld = /^---\s+([^\t\r\n]+?)(?:\t.*)?$/u.exec(line);
          if (mOld && i + 1 < lines.length) {
            const mNew = /^\+\+\+\s+([^\t\r\n]+?)(?:\t.*)?$/u.exec(lines[i + 1]);
            if (mNew) {
              const pOld = stripDiffPrefix(mOld[1]);
              const pNew = stripDiffPrefix(mNew[1]);
              if (pOld && pOld !== '/dev/null' && pOld !== 'dev/null') targets.push(pOld);
              if (pNew && pNew !== '/dev/null' && pNew !== 'dev/null') targets.push(pNew);
              i += 1;
            }
          }
        }
      }
    }
  }
  return [...new Set(targets)];
}

function isPatchOversized(args = {}) {
  if (!args || typeof args !== 'object') return false;
  if (args.patchOversized === true) return true;
  if (typeof args.patch === 'string' && Buffer.byteLength(args.patch, 'utf8') > MAX_PATCH_BYTES) {
    return true;
  }
  return false;
}

function splitSegments(rawPath) {
  return String(rawPath || '').split(/[\\/]+/u).filter(Boolean);
}

/**
 * POSIX left-to-right physical path resolver.
 * Resolves every symlink component against its physical parent before handling `..`,
 * so `symlinkDir/..` and relative symlinks inside symlinked dirs match OS `open()` semantics.
 * Returns `null` when symlink hops exceed MAX_SYMLINK_HOPS (caller must fail closed).
 */
function safeRealpath(targetPath, baseDir = '') {
  let expanded = stripWinExtendedPrefix(expandHome(targetPath));
  if (!expanded) return null;

  const resolveBase = () => {
    if (baseDir) return safeRealpath(baseDir, '');
    const procCwd = stripWinExtendedPrefix(process.cwd());
    try {
      return realpathNativeSync(procCwd);
    } catch (err) {
      return err?.code === 'ENOENT' ? procCwd : null;
    }
  };
  let physBase = null;
  if (process.platform === 'win32') {
    if (/^[\\/](?![\\/])/u.test(expanded)) {
      physBase = resolveBase();
      if (!physBase) return null;
      const baseRoot = parse(physBase).root;
      if (/^[A-Za-z]:[\\/]/u.test(baseRoot)) {
        expanded = `${baseRoot.slice(0, 2)}${expanded}`;
      }
    } else if (/^[A-Za-z]:(?![\\/])/u.test(expanded)) {
      physBase = resolveBase();
      if (!physBase) return null;
      const targetDrive = expanded[0].toLowerCase();
      const baseDrive = /^[A-Za-z]:/u.test(physBase) ? physBase[0].toLowerCase() : '';
      if (!baseDrive || targetDrive !== baseDrive) return null;
      expanded = join(physBase, expanded.slice(2));
    }
  }

  let cur;
  let queue;
  if (isAbsolute(expanded)) {
    const parsed = parse(expanded);
    cur = parsed.root || sep;
    queue = splitSegments(expanded.slice(cur.length));
  } else {
    physBase = physBase || resolveBase();
    if (!physBase) return null;
    cur = physBase;
    queue = splitSegments(expanded);
  }

  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    let lst = null;
    try {
      lst = lstatSync(next);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        cur = next;
        continue;
      }
      return null;
    }
    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        return null;
      }
      let linkTarget;
      try {
        linkTarget = stripWinExtendedPrefix(readlinkSync(next));
      } catch {
        return null;
      }
      if (process.platform === 'win32' && /^[\\/](?![\\/])/u.test(linkTarget)) {
        const curRoot = parse(cur).root;
        if (/^[A-Za-z]:[\\/]/u.test(curRoot)) {
          linkTarget = `${curRoot.slice(0, 2)}${linkTarget}`;
        }
      }
      if (isAbsolute(linkTarget)) {
        const parsedLink = parse(linkTarget);
        cur = parsedLink.root || sep;
        queue = [...splitSegments(linkTarget.slice(cur.length)), ...queue];
      } else {
        queue = [...splitSegments(linkTarget), ...queue];
      }
      continue;
    }
    cur = next;
  }

  try {
    return realpathNativeSync(cur);
  } catch (err) {
    if (err?.code === 'ENOENT') return cur;
    return null;
  }
}

function normalizeForCompare(p) {
  return normalizePathForCompare(p);
}

function isInsidePhysicalWorkspace(physTarget, physCwd) {
  if (!physCwd || !physTarget) return true; // fail closed
  const realCwd = normalizeForCompare(physCwd);
  const realTarget = normalizeForCompare(physTarget);
  const rel = relative(realCwd, realTarget);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  if (isAbsolute(rel)) return false;
  return true;
}

function isInteractiveContext({ interactive, surface, platform } = {}) {
  if (interactive !== true) return false;
  const surf = String(surface || '').trim().toLowerCase();
  const plat = String(platform || '').trim().toLowerCase();
  if (surf && NON_INTERACTIVE_SURFACES.has(surf)) return false;
  if (plat && NON_INTERACTIVE_SURFACES.has(plat)) return false;
  if (surf && !INTERACTIVE_SURFACES.has(surf)) return false;
  if (plat && !INTERACTIVE_SURFACES.has(plat)) return false;
  return true;
}

function safeErrorText(err) {
  const raw = err?.message || String(err || 'Bridge error');
  return redactSecrets(raw);
}

const BLOCK_EDIT_MESSAGE =
  'Model Scheduler Global Mode is active: run `run_detail_plan` and `run_code_implement` before directly editing workspace source files (or add "don\'t use ms" / "不用 ms" to opt out).';

export function createHermesBridgeHandler({
  pluginRoot = '',
  env = process.env,
  fetchImpl = fetch,
  openBrowserImpl = openLoopbackUrlInBrowser,
  serviceFactory = null,
  consoleServerFactory = null,
  uiDir = '',
} = {}) {
  const resolvedPluginRoot = pluginRoot || resolveDefaultPluginRoot(env);
  const isNestedOrDisabled = () =>
    Number(env?.MODEL_SCHEDULER_DEPTH || 0) >= 1 || env?.MODEL_SCHEDULER_DISABLE_HOOKS === '1';

  const profiles = new Map();
  const sessions = new Map();

  const getSessionState = (dataDir, sessionId) => {
    const sid = String(sessionId || '').trim();
    if (!sid) {
      // Ephemeral state when host omitted sessionId — prevents cross-session bleed.
      return { optedOut: false, implementedThisTurn: false };
    }
    const key = `${normalizePathForCompare(dataDir)}::${sid}`;
    let st = sessions.get(key);
    if (st) {
      // Refresh LRU order.
      sessions.delete(key);
      sessions.set(key, st);
      return st;
    }
    if (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
    st = { optedOut: false, implementedThisTurn: false };
    sessions.set(key, st);
    return st;
  };

  const getProfileEntry = async (rawDataDir = '') => {
    const { canonicalDataDir } = resolveHostDataSurface(String(rawDataDir || ''), { env });
    const mapKey = normalizePathForCompare(canonicalDataDir);
    let entry = profiles.get(mapKey);
    if (!entry) {
      const service = serviceFactory
        ? serviceFactory({ dataDir: canonicalDataDir, env, fetchImpl })
        : new ModelSchedulerHermesService({ dataDir: canonicalDataDir, env, fetchImpl });
      const initPromise = Promise.resolve(service.init()).catch((err) => {
        profiles.delete(mapKey);
        throw err;
      });
      entry = { dataDir: canonicalDataDir, mapKey, service, initPromise, consoleServer: null };
      profiles.set(mapKey, entry);
    }
    await entry.initPromise;
    return entry;
  };

  const disposeProfile = async (rawDataDir = '') => {
    const { canonicalDataDir } = resolveHostDataSurface(String(rawDataDir || ''), { env });
    const mapKey = normalizePathForCompare(canonicalDataDir);
    const entry = profiles.get(mapKey);
    if (!entry) return;
    profiles.delete(mapKey);
    for (const key of [...sessions.keys()]) {
      if (key.startsWith(`${mapKey}::`)) {
        sessions.delete(key);
      }
    }
    try {
      if (entry.consoleServer && typeof entry.consoleServer.stop === 'function') {
        await entry.consoleServer.stop();
      }
    } catch {
      // best-effort dispose
    }
    try {
      if (entry.service && typeof entry.service.shutdown === 'function') {
        await entry.service.shutdown();
      }
    } catch {
      // best-effort dispose
    }
  };

  const ensureConsole = async (rawDataDir = '') => {
    const entry = await getProfileEntry(rawDataDir);
    if (!entry.consoleServer) {
      const resolvedUiDir = uiDir || join(resolvedPluginRoot, 'ui');
      entry.consoleServer = consoleServerFactory
        ? consoleServerFactory({ service: entry.service, uiDir: resolvedUiDir })
        : new HermesConsoleServer({ service: entry.service, uiDir: resolvedUiDir });
    }
    const started = await entry.consoleServer.start();
    const url =
      typeof started === 'string'
        ? started
        : typeof started?.url === 'string'
          ? started.url
          : '';
    if (!url) {
      throw new Error('Failed to start Model Scheduler console server.');
    }
    return { url, entry };
  };

  const handle = async (method, rawParams = {}) => {
    const params = rawParams && typeof rawParams === 'object' ? rawParams : {};
    const rawDataDir = typeof params.dataDir === 'string' ? params.dataDir : '';
    const args = params.args && typeof params.args === 'object' ? params.args : {};

    switch (method) {
      case 'health': {
        return { ok: true, guarded: isNestedOrDisabled() };
      }

      case 'profile.dispose': {
        await disposeProfile(rawDataDir);
        return { ok: true };
      }

      case 'tool.open_scheduler_console': {
        const { url } = await ensureConsole(rawDataDir);
        const allowOpen = args.openBrowser === true && isInteractiveContext(params);
        const opened = allowOpen ? Boolean(openBrowserImpl(url)) : false;
        return {
          text: `Model Scheduler console is ready. Open this one-time authenticated URL in your browser:\n${url}`,
          data: { ok: true, consoleUrl: url, opened },
          isError: false,
        };
      }

      case 'tool.get_routing_summary': {
        const { service } = await getProfileEntry(rawDataDir);
        const res = await service.getRoutingSummary(args);
        return { text: res.text, data: res.data || {}, isError: false };
      }

      case 'tool.run_detail_plan': {
        const workspacePath = String(args.workspacePath || params.cwd || '').trim();
        if (!workspacePath) {
          return {
            text: 'workspacePath is required (no active session cwd available). Provide an explicit project directory path.',
            data: {},
            isError: true,
          };
        }
        const { service } = await getProfileEntry(rawDataDir);
        const sessionId = String(params.sessionId || args.sessionId || '').trim() || undefined;
        const res = await service.runStageTool({
          stage: 'plan',
          args: { ...args, workspacePath, ...(sessionId ? { sessionId } : {}) },
        });
        return { text: res.text, data: res.meta || {}, isError: Boolean(res.isError) };
      }

      case 'tool.run_code_implement': {
        const workspacePath = String(args.workspacePath || params.cwd || '').trim();
        if (!workspacePath) {
          return {
            text: 'workspacePath is required (no active session cwd available). Provide an explicit project directory path.',
            data: {},
            isError: true,
          };
        }
        const { service } = await getProfileEntry(rawDataDir);
        const sessionId = String(params.sessionId || args.sessionId || '').trim() || undefined;
        const res = await service.runStageTool({
          stage: 'implement',
          args: {
            ...args,
            spec: args.spec ?? args.specification ?? '',
            workspacePath,
            ...(sessionId ? { sessionId } : {}),
          },
        });
        return { text: res.text, data: res.meta || {}, isError: Boolean(res.isError) };
      }

      case 'tool.poll_scheduler_run': {
        const { service } = await getProfileEntry(rawDataDir);
        const res = await service.pollSchedulerRun(args);
        return { text: res.text, data: res.meta || {}, isError: Boolean(res.isError) };
      }

      case 'command.ms': {
        const rawArgs = String(params.rawArgs ?? '').trim();
        const lower = rawArgs.toLowerCase();
        if (!rawArgs || lower === 'console' || lower === 'ui' || lower === 'open') {
          const { url } = await ensureConsole(rawDataDir);
          const allowOpen = isInteractiveContext(params) && (lower === 'open' || lower === 'console');
          const opened = allowOpen ? Boolean(openBrowserImpl(url)) : false;
          return {
            text: opened
              ? `Opened Model Scheduler console:\n${url}`
              : `Model Scheduler console is ready:\n${url}`,
            consoleUrl: url,
            opened,
          };
        }
        if (lower === 'status' || lower === 'summary') {
          const { service } = await getProfileEntry(rawDataDir);
          const res = await service.getRoutingSummary();
          return { text: res.text, data: res.data || {} };
        }
        const modeMatch = /^mode\s+(keywords|global)$/iu.exec(rawArgs);
        if (modeMatch) {
          const mode = modeMatch[1].toLowerCase();
          const { service } = await getProfileEntry(rawDataDir);
          await service.callAppEndpoint('app_manage_triggers', { action: 'set_mode', mode });
          return { text: `Model Scheduler trigger mode set to: ${mode}`, mode };
        }
        return { text: 'Usage: /ms [console | status | mode keywords | mode global]' };
      }

      case 'hook.turn_before_start': {
        if (isNestedOrDisabled()) return { context: null };
        const { dataDir, service } = await getProfileEntry(rawDataDir);
        await service.reloadAndSync();
        if (service.store.config?.routing?.workflowEnabled === false) return { context: null };
        const st = getSessionState(dataDir, params.sessionId);
        st.implementedThisTurn = false;
        const userText = extractUserMessageText(params.userMessage);
        st.optedOut = Boolean(userText && detectUserOptOut(userText));
        if (st.optedOut) return { context: null };

        const { createScript, uploadScript } = resolveColabScripts(resolvedPluginRoot);
        const context = buildHermesSystemPromptInjection(service.store.config, {
          userOptedOut: false,
          createScript,
          uploadScript,
          dataDir,
        });
        return { context: context || null };
      }

      case 'hook.tool_before_call': {
        if (isNestedOrDisabled()) return { block: null };
        const toolName = String(params.toolName || '').trim().toLowerCase();
        if (!WRITE_TOOL_NAMES.has(toolName)) return { block: null };

        const { dataDir, service } = await getProfileEntry(rawDataDir);
        await service.reloadAndSync();
        if (service.store.config?.routing?.workflowEnabled === false) return { block: null };
        const st = getSessionState(dataDir, params.sessionId);
        if (st.optedOut || st.implementedThisTurn) return { block: null };
        if (service.store.config?.triggerMode !== 'global') return { block: null };

        const eligibleImpl = countEligibleStageModels(
          service.store.config?.routing?.implement,
          service.store.config?.providers,
          { mode: 'parallel', preferCliOnly: true },
        );
        if (eligibleImpl <= 0) return { block: null };

        const cwd = String(params.cwd || '').trim();
        if (!cwd) {
          return { block: BLOCK_EDIT_MESSAGE };
        }

        if (isPatchOversized(args)) {
          return { block: BLOCK_EDIT_MESSAGE };
        }

        const targets = extractPatchTargets(args);
        if (targets.length === 0) {
          return { block: BLOCK_EDIT_MESSAGE };
        }

        const physCwd = safeRealpath(cwd);
        if (!physCwd) {
          return { block: BLOCK_EDIT_MESSAGE };
        }
        const hasBlockedSourceTarget = targets.some((target) => {
          const physTarget = safeRealpath(target, physCwd);
          if (!physTarget) return true; // fail closed on symlink loop / >MAX_SYMLINK_HOPS
          if (!isInsidePhysicalWorkspace(physTarget, physCwd)) return false;
          if (isProseDocPath(physTarget, physCwd)) return false;
          return true;
        });
        if (!hasBlockedSourceTarget) return { block: null };

        return { block: BLOCK_EDIT_MESSAGE };
      }

      case 'hook.tool_finished': {
        if (isNestedOrDisabled()) return { unlocked: false };
        const toolName = String(params.toolName || '').trim().toLowerCase();
        if (!UNLOCK_TOOL_NAMES.has(toolName)) return { unlocked: false };
        if (params.errorType || params.errorMessage) return { unlocked: false };
        if (
          params.status &&
          String(params.status).toLowerCase() !== 'succeeded' &&
          String(params.status).toLowerCase() !== 'ok' &&
          String(params.status).toLowerCase() !== 'success'
        ) {
          return { unlocked: false };
        }
        const text = extractResultText(params.result).trim();
        if (!text || isStrippedRunResultFailureText(text)) return { unlocked: false };

        const firstLine = text.split(/\r?\n/u, 1)[0] || '';
        const isStage3Succeeded =
          /^\[Model Scheduler Stage 3 Implementation\][^\n]*\bstatus=succeeded\b/u.test(firstLine);
        if (!isStage3Succeeded) return { unlocked: false };

        const { dataDir } = await getProfileEntry(rawDataDir);
        const st = getSessionState(dataDir, params.sessionId);
        st.implementedThisTurn = true;
        return { unlocked: true };
      }

      case 'shutdown': {
        await shutdown();
        return { ok: true };
      }

      default:
        throw new Error(`Unknown bridge method: ${method}`);
    }
  };

  let shuttingDown = null;
  const shutdown = async () => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      const entries = [...profiles.values()];
      profiles.clear();
      sessions.clear();
      for (const entry of entries) {
        try {
          if (entry.consoleServer && typeof entry.consoleServer.stop === 'function') {
            await entry.consoleServer.stop();
          }
        } catch {
          // best-effort shutdown
        }
        try {
          if (entry.service && typeof entry.service.shutdown === 'function') {
            await entry.service.shutdown();
          }
        } catch {
          // best-effort shutdown
        }
      }
    })();
    return shuttingDown;
  };

  return { handle, shutdown };
}

function startStdioBridge() {
  const { handle, shutdown } = createHermesBridgeHandler();

  process.stdout.on('error', () => {
    // Ignore broken pipe when host closes stdout early.
  });

  const writeResponse = (payload, onDone) => {
    let serialized;
    try {
      serialized = `${JSON.stringify(payload)}\n`;
    } catch {
      serialized = `${JSON.stringify({ id: payload?.id ?? null, ok: false, error: 'Bridge response serialization failed.' })}\n`;
    }
    try {
      process.stdout.write(serialized, () => {
        if (typeof onDone === 'function') onDone();
      });
    } catch {
      if (typeof onDone === 'function') onDone();
    }
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let inFlight = 0;
  let eofSeen = false;
  let exitStarted = false;

  const maybeFinish = async () => {
    if (exitStarted || !eofSeen || inFlight > 0) return;
    exitStarted = true;
    try {
      await shutdown();
    } finally {
      process.exit(0);
    }
  };

  rl.on('line', (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      writeResponse({ id: null, ok: false, error: 'Invalid JSON request.' });
      return;
    }
    const id = req?.id ?? null;
    const method = typeof req?.method === 'string' ? req.method : '';
    const params = req?.params && typeof req.params === 'object' ? req.params : {};
    inFlight += 1;
    Promise.resolve()
      .then(() => handle(method, params))
      .then(
        (result) => {
          writeResponse({ id, ok: true, result }, () => {
            inFlight -= 1;
            if (method === 'shutdown') {
              eofSeen = true;
              rl.close();
            }
            void maybeFinish();
          });
        },
        (err) => {
          writeResponse({ id, ok: false, error: safeErrorText(err) }, () => {
            inFlight -= 1;
            void maybeFinish();
          });
        },
      );
  });

  const onInputEnd = () => {
    eofSeen = true;
    void maybeFinish();
  };

  const handleSignal = () => {
    if (exitStarted) return;
    exitStarted = true;
    eofSeen = true;
    try {
      rl.close();
      process.stdin.pause();
    } catch {
      // ignore close errors
    }
    const safetyTimer = setTimeout(() => {
      process.exit(0);
    }, 3500);
    if (typeof safetyTimer.unref === 'function') safetyTimer.unref();
    Promise.resolve(shutdown()).finally(() => {
      clearTimeout(safetyTimer);
      process.exit(0);
    });
  };

  rl.on('close', onInputEnd);
  process.stdin.on('end', onInputEnd);
  process.stdin.on('close', onInputEnd);
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}

if (isSameEntryPath(import.meta.url, process.argv[1])) {
  startStdioBridge();
}
