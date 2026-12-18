/**
 * Official OpenAI Codex CLI (`codex exec`) adapter.
 * Uses an isolated temporary CODEX_HOME so user's global ~/.codex is never modified,
 * and passes the pay-as-you-go API key via CODEX_API_KEY env var only (never on disk).
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { normalizeBaseUrl } from '../catalog.mjs';
import { buildIsolatedRunnerEnv, runChildProcess } from './base.mjs';

function escapeTomlString(value) {
  return String(value ?? '').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

export async function runCodexTask({
  executable,
  prompt,
  model,
  baseUrl,
  wireApi = 'responses',
  apiKey,
  workspacePath,
  dataDir = '',
  stage,
  sandbox,
  effort = '',
  timeoutSec = 300,
  signal,
  secrets = [],
}) {
  if (!model || !String(model).trim()) {
    return {
      ok: false,
      output: '',
      error: 'Model ID is empty. Specify a model ID on this queue node or provider.',
      status: 400,
      exitCode: 400,
      stderr: '400 Model ID is empty',
      stdout: '',
      timedOut: false,
      aborted: false,
      durationMs: 0,
    };
  }
  // Codex CLI refuses to create helper binaries when CODEX_HOME is inside os.tmpdir().
  // Create ephemeral CODEX_HOME under the active ${PLUGIN_DATA}/.codex-tmp and remove it on exit.
  const baseDataDir =
    dataDir ||
    process.env.MODEL_SCHEDULER_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'model-scheduler');
  const codexScratchBase = join(baseDataDir, '.codex-tmp');
  await mkdir(codexScratchBase, { recursive: true });
  const tempHome = await mkdtemp(join(codexScratchBase, 'run-'));
  const lastMsgFile = join(tempHome, 'last-message.txt');
  try {
    const normalizedUrl = normalizeBaseUrl(baseUrl, 'openai') || 'https://api.openai.com/v1';
    const isCustomGateway = !/^https:\/\/api\.openai\.com(?:\/|$)/iu.test(normalizedUrl);
    // Modern Codex CLI (v0.178+) removed `wire_api = "chat"` and strictly requires `"responses"`.
    const wire = 'responses';
    const tomlLines = [
      'disable_response_storage = true',
      `model = "${escapeTomlString(String(model).trim())}"`,
      'model_provider = "model_scheduler"',
      'approval_policy = "never"',
    ];
    if (effort) {
      tomlLines.push(`model_reasoning_effort = "${escapeTomlString(String(effort).trim())}"`);
    }
    tomlLines.push(
      '',
      '[model_providers.model_scheduler]',
      'name = "Model_Scheduler Gateway"',
      `base_url = "${escapeTomlString(normalizedUrl)}"`,
      ...(isCustomGateway ? [`model_catalog_url = "${escapeTomlString(`${normalizedUrl}/models`)}"`] : []),
      `wire_api = "${wire}"`,
      'env_key = "CODEX_API_KEY"',
      '',
    );
    const toml = tomlLines.join('\n');

    await writeFile(join(tempHome, 'config.toml'), toml, 'utf8');

    const env = buildIsolatedRunnerEnv({
      CODEX_HOME: tempHome,
      CODEX_API_KEY: apiKey,
      MODEL_SCHEDULER_DEPTH: String(Number(process.env.MODEL_SCHEDULER_DEPTH || 0) + 1),
    });

    const effectiveSandbox = sandbox || (stage === 'plan' ? 'read-only' : 'workspace-write');
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      effectiveSandbox,
      '--json',
      '-o',
      lastMsgFile,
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

    let output = '';
    if (existsSync(lastMsgFile)) {
      output = (await readFile(lastMsgFile, 'utf8')).trim();
    }
    if (!output) {
      output = extractTextFromNdjson(res.stdout) || res.stdout.trim();
    }

    const ok = res.ok && (stage === 'implement' || Boolean(output));
    return {
      ok,
      output,
      error:
        res.error ||
        (!ok ? res.stderr.trim() || (stage === 'plan' && !output ? 'Codex CLI returned an empty planning response.' : res.stdout.trim()) : ''),
      usage: extractUsageFromNdjson(res.stdout),
      exitCode: res.exitCode,
      stderr: res.stderr,
      stdout: res.stdout,
      timedOut: res.timedOut,
      aborted: res.aborted,
      durationMs: res.durationMs,
    };
  } finally {
    await rm(tempHome, { recursive: true, force: true }).catch(() => {});
  }
}

function extractTextFromNdjson(stdout) {
  const chunks = [];
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (typeof ev.response === 'string') chunks.push(ev.response);
      else if (typeof ev.text === 'string') chunks.push(ev.text);
      else if (ev.item?.type === 'agent_message' && typeof ev.item?.text === 'string') chunks.push(ev.item.text);
    } catch {
      // ignore non-json lines
    }
  }
  return chunks.join('\n').trim();
}

function extractUsageFromNdjson(stdout) {
  let usage = null;
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const ev = JSON.parse(t);
      if (ev.usage && typeof ev.usage === 'object') usage = ev.usage;
    } catch {
      // ignore
    }
  }
  return usage;
}
