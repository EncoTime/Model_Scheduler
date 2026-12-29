import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  buildPiModelsConfig,
  extractPiOutput,
  mapEffortToPi,
  runPiTask,
  sweepStalePiTmp,
} from '#core/runners/pi-runner.mjs';
import {
  getPreferredCliCandidates,
  resolveRuntimeRunner,
  resolveSubscriptionCliId,
} from '#core/router.mjs';

const tempDirs = [];

async function makeTempDir(prefix = 'ms-pi-runner-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Pi CLI runner', () => {
  it('maps effort levels cleanly to Pi thinking values', () => {
    assert.equal(mapEffortToPi('none'), 'off');
    assert.equal(mapEffortToPi('off'), 'off');
    assert.equal(mapEffortToPi('minimal'), 'minimal');
    assert.equal(mapEffortToPi('low'), 'low');
    assert.equal(mapEffortToPi('medium'), 'medium');
    assert.equal(mapEffortToPi('high'), 'high');
    assert.equal(mapEffortToPi('xhigh'), 'xhigh');
    assert.equal(mapEffortToPi('max'), 'max');
    assert.equal(mapEffortToPi('invalid'), '');
    assert.equal(mapEffortToPi(''), '');
  });

  it('builds models.json for all 4 wire APIs without plaintext keys', () => {
    const cases = [
      ['chat', 'openai-completions', 'https://api.deepseek.com/v1', 'deepseek-chat'],
      ['responses', 'openai-responses', 'https://api.openai.com/v1', 'gpt-5'],
      ['anthropic', 'anthropic-messages', 'https://api.anthropic.com', 'claude-sonnet-4'],
      ['gemini', 'google-generative-ai', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-2.5-pro'],
    ];
    for (const [wireApi, expectedApi, baseUrl, model] of cases) {
      const cfg = buildPiModelsConfig({ wireApi, baseUrl, model, apiKeyEnvName: 'MODEL_SCHEDULER_PI_API_KEY' });
      const prov = cfg.providers['ms-custom'];
      assert.equal(prov.api, expectedApi);
      assert.equal(prov.baseUrl, baseUrl);
      assert.equal(prov.apiKey, '$MODEL_SCHEDULER_PI_API_KEY');
      assert.deepEqual(prov.models, [{ id: model, name: model }]);
      assert.ok(!JSON.stringify(cfg).includes('sk-secret'));
    }
  });

  it('extracts text, usage, delta fallback, and error states from Pi JSONL events', () => {
    const agentEndStdout = [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'partial ' },
      }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'msg-end text' }], stopReason: 'stop' },
      }),
      JSON.stringify({
        type: 'agent_end',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'final agent_end answer' }],
            usage: { input: 120, output: 30, cacheRead: 15, totalTokens: 150 },
            stopReason: 'stop',
          },
        ],
      }),
    ].join('\n');

    const res1 = extractPiOutput(agentEndStdout);
    assert.equal(res1.sawJson, true);
    assert.equal(res1.text, 'final agent_end answer');
    assert.equal(res1.error, '');
    assert.deepEqual(res1.usage, {
      input_tokens: 120,
      output_tokens: 30,
      cached_tokens: 15,
      total_tokens: 150,
    });

    const deltaOnly = [
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello ' } }),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } }),
    ].join('\n');
    const res2 = extractPiOutput(deltaOnly);
    assert.equal(res2.text, 'hello world');

    const errStdout = JSON.stringify({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '429 rate limit exceeded',
          error: { status: 429, code: 'rate_limit' },
        },
      ],
    });
    const res3 = extractPiOutput(errStdout);
    assert.equal(res3.stopReason, 'error');
    assert.match(res3.error, /429 rate limit exceeded/);
    assert.equal(res3.status, 429);
    assert.equal(res3.errorCode, 'rate_limit');
  });

  it('runs PAYG mode in isolated temp PI_CODING_AGENT_DIR without leaking keys and cleans up', async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, 'data');
    const fakePi = join(dir, 'fake-pi.mjs');
    const secret = 'sk-pi-test-secret-99999';

    await writeFile(
      fakePi,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const agentDir = process.env.PI_CODING_AGENT_DIR || '';
const modelsRaw = readFileSync(join(agentDir, 'models.json'), 'utf8');
const hasPlaintextKey = modelsRaw.includes(${JSON.stringify(secret)});
const envKeyOk = process.env.MODEL_SCHEDULER_PI_API_KEY === ${JSON.stringify(secret)};
const depth = process.env.MODEL_SCHEDULER_DEPTH || '';
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const ev = {
  type: 'agent_end',
  messages: [{
    role: 'assistant',
    content: [{ type: 'text', text: JSON.stringify({ args, hasPlaintextKey, envKeyOk, depth, stdin, models: JSON.parse(modelsRaw) }) }],
    usage: { input: 10, output: 20, totalTokens: 30 },
    stopReason: 'stop',
  }],
};
process.stdout.write(JSON.stringify(ev) + '\\n');
`,
      'utf8',
    );
    await chmod(fakePi, 0o755);

    const res = await runPiTask({
      executable: process.platform === 'win32' ? process.execPath : fakePi,
      prompt: 'plan this change',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      wireApi: 'chat',
      apiKey: secret,
      workspacePath: dir,
      dataDir,
      stage: 'plan',
      effort: 'high',
      timeoutSec: 30,
      secrets: [secret],
    });

    // On POSIX, fakePi executes directly via shebang.
    if (process.platform !== 'win32') {
      assert.equal(res.ok, true, res.error || res.stderr);
      const payload = JSON.parse(res.output);
      assert.equal(payload.hasPlaintextKey, false);
      assert.equal(payload.envKeyOk, true);
      assert.equal(Number(payload.depth) >= 1, true);
      assert.equal(payload.stdin, 'plan this change');
      assert.ok(payload.args.includes('--mode'));
      assert.ok(payload.args.includes('json'));
      assert.ok(payload.args.includes('--no-session'));
      assert.ok(payload.args.includes('--no-extensions'));
      assert.ok(payload.args.includes('--tools'));
      assert.ok(payload.args.includes('read,grep,find,ls'));
      assert.ok(payload.args.includes('--thinking'));
      assert.ok(payload.args.includes('high'));
      assert.ok(payload.args.includes('--model'));
      assert.ok(payload.args.includes('ms-custom/deepseek-chat'));
      assert.ok(payload.args.includes('-p'));
      assert.equal(payload.models.providers['ms-custom'].apiKey, '$MODEL_SCHEDULER_PI_API_KEY');
      assert.ok(!res.output.includes(secret));
      assert.ok(!res.error.includes(secret));

      // Temp run-* directory must be cleaned up
      const scratchBase = join(dataDir, '.pi-tmp');
      if (existsSync(scratchBase)) {
        const remaining = await readdir(scratchBase);
        assert.deepEqual(remaining, []);
      }
    }

    // Missing model in PAYG mode fails immediately
    const missingModel = await runPiTask({
      executable: fakePi,
      prompt: 'hi',
      model: '',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: secret,
    });
    assert.equal(missingModel.ok, false);
    assert.equal(missingModel.status, 400);
  });

  it('sweeps stale .pi-tmp directories safely', async () => {
    const dir = await makeTempDir();
    const oldDir = join(dir, '.pi-tmp', 'run-old');
    await writeFile(join(dir, 'placeholder.txt'), 'ok', 'utf8');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(oldDir, { recursive: true });
    await sweepStalePiTmp(dir, -1);
    assert.equal(existsSync(oldDir), false);
  });

  it('wires pi into router candidate ordering and runner resolution including Gemini Native', async () => {
    assert.equal(resolveSubscriptionCliId({ cli: 'pi' }), 'pi');
    assert.deepEqual(getPreferredCliCandidates({ kind: 'subscription', cli: 'pi' }), ['pi']);
    assert.deepEqual(getPreferredCliCandidates({ kind: 'payg', wireApi: 'anthropic' }), ['claude', 'pi']);
    assert.deepEqual(
      getPreferredCliCandidates({ kind: 'payg', wireApi: 'chat', name: 'DeepSeek' }, 'deepseek-chat'),
      ['dsh', 'codex', 'pi'],
    );
    assert.deepEqual(
      getPreferredCliCandidates({ kind: 'payg', wireApi: 'chat', name: 'OpenAI' }, 'gpt-5'),
      ['codex', 'pi'],
    );

    const mockCliManager = {
      async resolveExecutable(id) {
        return id === 'pi' ? '/usr/bin/pi' : null;
      },
    };

    const geminiPi = await resolveRuntimeRunner({
      provider: { id: 'g', kind: 'payg', wireApi: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
      slot: { providerId: 'g', model: 'gemini-2.5-pro', runner: 'pi' },
      stage: 'plan',
      cliManager: mockCliManager,
      hasApiKey: true,
    });
    assert.equal(geminiPi.ok, true);
    assert.equal(geminiPi.runnerId, 'pi');

    const autoPiFallback = await resolveRuntimeRunner({
      provider: { id: 'd', kind: 'payg', wireApi: 'chat', baseUrl: 'https://api.deepseek.com/v1', name: 'DeepSeek' },
      slot: { providerId: 'd', model: 'deepseek-chat', runner: 'auto' },
      stage: 'implement',
      cliManager: mockCliManager,
      hasApiKey: true,
    });
    assert.equal(autoPiFallback.ok, true);
    assert.equal(autoPiFallback.runnerId, 'pi');
  });
});
