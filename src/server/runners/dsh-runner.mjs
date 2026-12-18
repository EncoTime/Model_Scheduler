/**
 * Official DeepSeek Harness CLI (`dsh --profile headless`) adapter.
 * Passes pay-as-you-go credentials via env vars without altering global DSH credentials.
 */

import { normalizeBaseUrl } from '../catalog.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './base.mjs';

export async function runDshTask({
  executable,
  prompt,
  model,
  baseUrl,
  apiKey,
  workspacePath,
  stage,
  sandbox,
  timeoutSec = 420,
  signal,
  secrets = [],
}) {
  const normalizedUrl = normalizeBaseUrl(baseUrl, 'deepseek') || 'https://api.deepseek.com/v1';
  const env = buildIsolatedRunnerEnv({
    DEEPSEEK_API_KEY: apiKey,
    DEEPSEEK_BASE_URL: normalizedUrl,
    MODEL_SCHEDULER_DEPTH: String(Number(process.env.MODEL_SCHEDULER_DEPTH || 0) + 1),
  });
  if (model) {
    env.DEEPSEEK_MODEL = model;
  }

  const permissionMode = sandbox || (stage === 'plan' ? 'read-only' : 'workspace-write');
  const args = [
    '--profile',
    'headless',
    '--json',
    '--permission-mode',
    permissionMode,
    '--approval-policy',
    'never',
    '-',
  ];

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

  const parsed = parseDshOutput(res.stdout);
  return {
    ok: res.ok,
    output: parsed.text || res.stdout.trim(),
    error: res.error || (!res.ok ? res.stderr.trim() || parsed.error || res.stdout.trim() : ''),
    usage: parsed.usage,
    exitCode: res.exitCode,
    stderr: res.stderr,
    stdout: res.stdout,
    timedOut: res.timedOut,
    aborted: res.aborted,
    durationMs: res.durationMs,
  };
}

function parseDshOutput(stdout) {
  const finalTexts = [];
  const fallbackTexts = [];
  let usage = null;
  let error = '';
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      const evType = String(ev.type || '').toLowerCase();
      const isToolNoise =
        evType.includes('tool') ||
        evType === 'command_output' ||
        evType === 'stdout' ||
        evType === 'stderr' ||
        Boolean(ev.toolName || ev.tool_call_id);

      if (evType === 'final' && typeof ev.message === 'string') {
        finalTexts.push(ev.message);
      } else if ((evType === 'final' || evType === 'result') && typeof ev.result === 'string') {
        finalTexts.push(ev.result);
      } else if ((evType === 'final' || evType === 'assistant') && typeof ev.text === 'string') {
        finalTexts.push(ev.text);
      } else if (!isToolNoise) {
        if (typeof ev.text === 'string') fallbackTexts.push(ev.text);
        else if (typeof ev.content === 'string') fallbackTexts.push(ev.content);
        else if (typeof ev.result === 'string') fallbackTexts.push(ev.result);
      }

      if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
      if (ev.error) error = typeof ev.error === 'string' ? ev.error : ev.error?.message || error;
    } catch {
      // ignore non-json lines
    }
  }
  const chosen = finalTexts.length > 0 ? finalTexts : fallbackTexts;
  return { text: chosen.join('\n').trim(), usage, error };
}
