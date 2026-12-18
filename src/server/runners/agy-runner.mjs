/**
 * Official Antigravity CLI (`agy`) adapter:
 * - Uses unmodified official `agy` binary in headless mode (`agy -p`)
 * - Injects MODEL_SCHEDULER_DEPTH to hard-prevent recursive scheduling loops
 * - Provides `agy usage --json` and `agy models` queries
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgyQuotaOrEmpty } from './agy-quota-helper.mjs';
import { parseAgyModelsOutput } from '../catalog.mjs';
import { buildAgyIsolatedEnv, runChildProcess } from './base.mjs';

export async function fetchAgyUsageFromCli(cliManager) {
  const cli = await cliManager.resolveExecutable('agy');
  if (!cli) {
    return { ok: false, groups: [], error: 'Antigravity CLI (agy) is not installed.' };
  }
  const res = await runChildProcess({
    executable: cli.executable,
    args: ['usage', '--json'],
    timeoutMs: 25_000,
  });
  if (!res.ok) {
    return {
      ok: false,
      groups: [],
      error: (res.stderr || res.stdout || res.error || 'agy usage failed').trim().slice(0, 200),
    };
  }
  const groups = parseAgyQuotaOrEmpty(res.stdout);
  return {
    ok: true,
    groups,
    error: groups.length === 0 ? 'agy usage returned no quota rows (may be using Gemini API key mode).' : '',
  };
}

export async function fetchAgyModelsFromCli(cliManager) {
  const cli = await cliManager.resolveExecutable('agy');
  if (!cli) {
    return { ok: false, models: [], error: 'Antigravity CLI (agy) is not installed.' };
  }
  const res = await runChildProcess({
    executable: cli.executable,
    args: ['models'],
    timeoutMs: 20_000,
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      error: (res.stderr || res.stdout || res.error || 'agy models failed').trim().slice(0, 200),
    };
  }
  return {
    ok: true,
    models: parseAgyModelsOutput(res.stdout),
    error: '',
  };
}

export async function runAgyTask({ executable, prompt, model, workspacePath, stage, effort = '', timeoutSec = 300, signal }) {
  const currentDepth = Number(process.env.MODEL_SCHEDULER_DEPTH || 0);
  const env = buildAgyIsolatedEnv({
    MODEL_SCHEDULER_DEPTH: String(currentDepth + 1),
  });

  const guardPrefix =
    stage === 'plan'
      ? '[READ-ONLY] No file edits, no artifacts, no model-scheduler MCP calls. Prefer built-in file/search tools over shell commands.\n\n'
      : '[IMPLEMENTATION] Implement inside workspace cleanly; do not invoke model-scheduler MCP tools. Return a concise summary.\n\n';

  const fullPrompt = guardPrefix + prompt;
  let tempPromptDir = null;
  let cliPromptArg = fullPrompt;

  try {
    // Windows CreateProcess has a ~32 KB command-line limit; spill very large prompts to a temp file
    if (fullPrompt.length > 24_000) {
      tempPromptDir = await mkdtemp(join(tmpdir(), 'ms-agy-prompt-'));
      const promptFile = join(tempPromptDir, 'task.md');
      await writeFile(promptFile, fullPrompt, 'utf8');
      cliPromptArg = `Read and follow the complete task specification in this file verbatim: ${promptFile}`;
    }

    const args =
      stage === 'plan'
        ? [
            '--mode',
            'plan',
            '--sandbox',
            '--output-format',
            'json',
            '--print-timeout',
            `${Math.max(30, timeoutSec)}s`,
          ]
        : [
            '--mode',
            'auto',
            '--sandbox',
            '--disable-slash-commands',
            '--output-format',
            'json',
            '--print-timeout',
            `${Math.max(30, timeoutSec)}s`,
          ];
    if (model) {
      args.push('--model', model);
    }
    if (effort) {
      args.push('--effort', effort);
    }
    args.push('-p', cliPromptArg);

    const res = await runChildProcess({
      executable,
      args,
      cwd: workspacePath || process.cwd(),
      env,
      timeoutMs: (timeoutSec + 15) * 1000,
      signal,
    });

    let parsed = null;
    try {
      const trimmed = res.stdout.trim();
      const lastLine = trimmed.split(/\r?\n/u).reverse().find((l) => l.trim().startsWith('{'));
      if (lastLine) parsed = JSON.parse(lastLine);
    } catch {
      // fallback to plain stdout
    }

    const output = (parsed?.response ?? res.stdout).trim();
    const ok = res.ok && (!parsed || parsed.status === 'SUCCESS') && (stage === 'implement' || Boolean(output));
    return {
      ok,
      output,
      error:
        parsed?.error ||
        res.error ||
        (!ok ? res.stderr.trim() || (stage === 'plan' && !output ? 'Antigravity CLI returned an empty planning response.' : '') : ''),
      usage: parsed?.usage || null,
      exitCode: res.exitCode,
      stderr: res.stderr,
      stdout: res.stdout,
      timedOut: res.timedOut,
      aborted: res.aborted,
      durationMs: res.durationMs,
    };
  } finally {
    if (tempPromptDir) {
      await rm(tempPromptDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
