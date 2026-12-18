/**
 * Official OpenCode CLI (`opencode run`) adapter.
 * Compliantly reuses the user's single authenticated OpenCode Go CLI session.
 */

import { parseOpencodeModelsOutput } from '../catalog.mjs';
import { buildPackyOpencodeProviderOptions } from '../packycode.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './base.mjs';

export { buildPackyOpencodeProviderOptions };

export async function fetchOpencodeModelsFromCli(cliManager, apiKey = '') {
  const cli = await cliManager.resolveExecutable('opencode');
  if (!cli) {
    return { ok: false, models: [], error: 'OpenCode CLI (opencode) is not installed.' };
  }
  const env = buildIsolatedRunnerEnv(apiKey ? { OPENCODE_API_KEY: apiKey } : {});
  const res = await runChildProcess({
    executable: cli.executable,
    args: apiKey ? ['models', '--standalone'] : ['models'],
    env,
    timeoutMs: 20_000,
    secrets: apiKey ? [apiKey] : [],
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      error: (res.stderr || res.stdout || res.error || 'opencode models failed').trim().slice(0, 200),
    };
  }
  return {
    ok: true,
    models: parseOpencodeModelsOutput(res.stdout),
    error: '',
  };
}

export async function runOpencodeTask({
  executable,
  prompt,
  model,
  apiKey = '',
  workspacePath,
  stage,
  timeoutSec = 420,
  signal,
  secrets = [],
}) {
  const env = buildIsolatedRunnerEnv({
    MODEL_SCHEDULER_DEPTH: String(Number(process.env.MODEL_SCHEDULER_DEPTH || 0) + 1),
    ...(apiKey ? { OPENCODE_API_KEY: apiKey } : {}),
  });
  const allSecrets = apiKey ? [...secrets, apiKey] : secrets;

  const prefixedPrompt =
    stage === 'plan' && !prompt.includes('READ-ONLY')
      ? '[READ-ONLY] Do not edit or create files. Return a concise file-level specification.\n\n' + prompt
      : prompt;

  // Always pass --standalone in headless runs so injected OPENCODE_API_KEY and isolated env
  // never collide with a background OpenCode server session.
  const args = ['run', '--format', 'json', '--archived', '--standalone'];
  if (stage === 'implement') {
    args.push('--auto');
  }
  if (model) {
    // OpenCode CLI requires `provider/model` format; bare IDs from OpenCode Go HTTP /models map to `opencode-go/<model>`
    const normalizedModel = String(model).includes('/') ? String(model).trim() : `opencode-go/${String(model).trim()}`;
    args.push('--model', normalizedModel);
  }

  const res = await runChildProcess({
    executable,
    args,
    cwd: workspacePath || process.cwd(),
    env,
    stdinText: prefixedPrompt,
    timeoutMs: timeoutSec * 1000,
    signal,
    secrets: allSecrets,
  });

  const parsed = extractOpencodeOutput(res.stdout);
  const ok = res.ok && (stage === 'implement' || Boolean(parsed.text || res.stdout.trim()));
  return {
    ok,
    output: parsed.text || res.stdout.trim(),
    error: res.error || (!ok ? res.stderr.trim() || res.stdout.trim() : ''),
    usage: parsed.usage,
    exitCode: res.exitCode,
    stderr: res.stderr,
    stdout: res.stdout,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
  };
}

function extractOpencodeOutput(stdout) {
  const parts = [];
  let usage = null;
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (typeof ev.text === 'string') parts.push(ev.text);
      else if (typeof ev.content === 'string') parts.push(ev.content);
      else if (typeof ev.part?.text === 'string') parts.push(ev.part.text);
      else if (typeof ev.response === 'string') parts.push(ev.response);
      if (ev.usage && typeof ev.usage === 'object') {
        usage = ev.usage;
      } else if (ev.part?.tokens && typeof ev.part.tokens === 'object') {
        const tok = ev.part.tokens;
        usage = {
          input_tokens: tok.input ?? tok.input_tokens ?? 0,
          output_tokens: tok.output ?? tok.output_tokens ?? 0,
        };
      } else if (ev.tokens && typeof ev.tokens === 'object') {
        usage = {
          input_tokens: ev.tokens.input ?? ev.tokens.input_tokens ?? 0,
          output_tokens: ev.tokens.output ?? ev.tokens.output_tokens ?? 0,
        };
      }
    } catch {
      // ignore
    }
  }
  return { text: parts.join('\n').trim(), usage };
}
