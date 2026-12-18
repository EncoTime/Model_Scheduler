/**
 * Official Claude Code CLI (`claude -p`) adapter for pay-as-you-go API keys.
 */

import { normalizeBaseUrl } from '../catalog.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './base.mjs';

export async function runClaudeTask({
  executable,
  prompt,
  model,
  baseUrl,
  apiKey,
  workspacePath,
  stage,
  effort = '',
  disableGitInstructions = true,
  disable1mContext = false,
  timeoutSec = 300,
  signal,
  secrets = [],
}) {
  const normalizedUrl = normalizeBaseUrl(baseUrl, 'claude');
  const isCustomRelay = Boolean(normalizedUrl && normalizedUrl !== 'https://api.anthropic.com');

  const envOverrides = {
    // `--bare` mode strictly authenticates via ANTHROPIC_API_KEY (never reads keychain/OAuth)
    ANTHROPIC_API_KEY: apiKey,
    MODEL_SCHEDULER_DEPTH: String(Number(process.env.MODEL_SCHEDULER_DEPTH || 0) + 1),
    // Prevent background updater, telemetry, and nonessential network traffic in headless runs
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_BUG_COMMAND: '1',
    DISABLE_ERROR_REPORTING: '1',
  };

  if (isCustomRelay) {
    envOverrides.ANTHROPIC_BASE_URL = normalizedUrl;
    // Prevent experimental beta headers from causing 400/422 on third-party relays (e.g. PackyCode)
    envOverrides.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
    // Stabilize prompt cache keys across file edits on pay-as-you-go relays (official PackyCode guidance)
    if (disableGitInstructions !== false) {
      envOverrides.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
    }
  } else if (disableGitInstructions === true) {
    envOverrides.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '1';
  }

  if (disable1mContext === true) {
    envOverrides.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
  }

  // When routing non-Claude models (e.g., DeepSeek / GLM / Kimi / MiniMax on PackyCode) through Claude Code,
  // pin default Haiku/Sonnet/Opus subagent models to the selected model so internal auxiliary calls don't fail.
  const trimmedModel = String(model ?? '').trim();
  if (isCustomRelay && trimmedModel && !/claude|opus|sonnet|haiku/iu.test(trimmedModel)) {
    envOverrides.ANTHROPIC_DEFAULT_HAIKU_MODEL = trimmedModel;
    envOverrides.ANTHROPIC_DEFAULT_SONNET_MODEL = trimmedModel;
    envOverrides.ANTHROPIC_DEFAULT_OPUS_MODEL = trimmedModel;
  }

  const env = buildIsolatedRunnerEnv(envOverrides);

  // --bare skips user hooks/plugins/keychain (strictly uses ANTHROPIC_API_KEY),
  // --permission-mode dontAsk guarantees headless runs never block on interactive prompts,
  // --strict-mcp-config avoids loading unrelated user MCP servers.
  const args = ['-p', '--bare', '--strict-mcp-config', '--output-format', 'json', '--permission-mode', 'dontAsk'];
  if (model) {
    args.push('--model', model);
  }
  if (effort) {
    args.push('--effort', effort);
  }
  if (stage === 'plan') {
    args.push('--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep');
  } else {
    args.push('--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash');
  }

  const res = await runChildProcess({
    executable,
    args,
    cwd: workspacePath || process.cwd(),
    env,
    stdinText: prompt,
    timeoutMs: timeoutSec * 1000,
    signal,
    secrets: [...secrets, apiKey].filter(Boolean),
  });

  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    // fallback
  }

  const ok = res.ok && (!parsed || !parsed.is_error);
  return {
    ok,
    output: parsed?.result || res.stdout.trim(),
    error: parsed?.is_error ? String(parsed.result || res.stderr) : res.error || (!ok ? res.stderr.trim() : ''),
    usage: parsed?.usage || null,
    exitCode: res.exitCode,
    stderr: res.stderr,
    stdout: res.stdout,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
  };
}
