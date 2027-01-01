import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import {
  buildColabVmResumableUploadPython,
  buildGcloudEnv,
  COLAB_DRIVE_LOGIN_CMD,
  ensureDriveOutputFolder,
  getAdcDriveStatus,
  inferMimeTypeFromPath,
  initiateDriveResumableUpload,
  validateDriveResumableSessionUrl,
} from '#core/colab-drive.mjs';
import {
  ColabIdleTracker,
  createColabRuntime,
  inspectColabRuntimeBeforeStop,
  isColabCapacityUnavailableError,
} from '#core/colab-ops.mjs';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { UI_TAB_MODULE_FILES, readUiStylesSource } from './helpers/ui-source.mjs';
import { createSchedulerServer, PLUGIN_VERSION } from '#agy/index.mjs';
import {
  COLAB_PRESETS_EXPORT_FORMAT,
  findColabPresetKeywordConflict,
  SchedulerStore,
} from '#agy/store.mjs';
import { translateServerMessage } from '#agy/ui/i18n.js';
import { readUiAppSource } from './helpers/ui-source.mjs';

const execFileAsync = promisify(execFile);

test('validateDriveResumableSessionUrl and inferMimeTypeFromPath enforce strict official contract', () => {
  const valid = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc123_xyz';
  assert.equal(validateDriveResumableSessionUrl(valid).ok, true);
  assert.equal(validateDriveResumableSessionUrl('http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc').ok, false);
  assert.equal(validateDriveResumableSessionUrl('https://evil.example.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc').ok, false);
  assert.equal(validateDriveResumableSessionUrl('https://user:pass@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc').ok, false);
  assert.equal(validateDriveResumableSessionUrl('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable').ok, false);

  assert.equal(inferMimeTypeFromPath('/content/out.mp4'), 'video/mp4');
  assert.equal(inferMimeTypeFromPath('/content/audio.wav'), 'audio/wav');
  assert.equal(inferMimeTypeFromPath('/content/unknown.xyz'), 'application/octet-stream');
});

test('ensureDriveOutputFolder and initiateDriveResumableUpload send exact official headers and redact tokens', async () => {
  const calls = [];
  const token = 'ya29.super-secret-adc-token-123456';
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (String(url).startsWith('https://www.googleapis.com/drive/v3/files?fields=')) {
      return new Response(JSON.stringify({ id: '1FolderAbCdEfGhIj', name: 'Colab_Outputs' }), { status: 200 });
    }
    if (String(url).includes('uploadType=resumable')) {
      return new Response('', {
        status: 200,
        headers: {
          Location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess_999',
        },
      });
    }
    return new Response('unexpected', { status: 500 });
  };

  const folderRes = await ensureDriveOutputFolder({
    accessToken: token,
    quotaProject: 'my-gcp-project',
    folderName: 'Colab_Outputs',
    fetchImpl: mockFetch,
  });
  assert.equal(folderRes.ok, true);
  assert.equal(folderRes.created, true);
  assert.equal(folderRes.folderId, '1FolderAbCdEfGhIj');
  assert.equal(calls[0].init.headers['X-Goog-User-Project'], 'my-gcp-project');
  assert.equal(calls[1].init.headers['Content-Type'], 'application/json; charset=UTF-8');

  const initRes = await initiateDriveResumableUpload({
    accessToken: token,
    quotaProject: 'my-gcp-project',
    filename: 'basketball.mp4',
    mimeType: 'video/mp4',
    fileSizeBytes: 600000,
    folderId: folderRes.folderId,
    fetchImpl: mockFetch,
  });
  assert.equal(initRes.ok, true);
  assert.ok(initRes.uploadUrl.includes('upload_id=sess_999'));
  const postHeaders = calls[2].init.headers;
  assert.equal(postHeaders.Authorization, `Bearer ${token}`);
  assert.equal(postHeaders['X-Goog-User-Project'], 'my-gcp-project');
  assert.equal(postHeaders['Content-Type'], 'application/json; charset=UTF-8');
  assert.equal(postHeaders['X-Upload-Content-Type'], 'video/mp4');
  assert.equal(postHeaders['X-Upload-Content-Length'], '600000');
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    name: 'basketball.mp4',
    parents: ['1FolderAbCdEfGhIj'],
  });

  // Error path must redact access token
  const failRes = await initiateDriveResumableUpload({
    accessToken: token,
    filename: 'bad.mp4',
    fileSizeBytes: 100,
    fetchImpl: async () => new Response(`denied token ${token}`, { status: 403 }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error.includes(token), false);
});

test('generated Colab VM Python uploader aligns 256 KiB chunks, handles 308 Range, and sends NO Authorization header', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-drive-py-'));
  const totalBytes = 600 * 1024; // 600 KiB -> 3 chunks of 256, 256, 88 KiB
  const sourceFile = join(dir, 'sample.mp4');
  const expectedBuf = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i++) expectedBuf[i] = i % 251;
  await writeFile(sourceFile, expectedBuf);

  const received = Buffer.alloc(totalBytes);
  const putRequests = [];

  const server = createServer((req, res) => {
    if (req.method !== 'PUT') {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const authHeader = req.headers.authorization || '';
      const rangeHeader = String(req.headers['content-range'] || '');
      putRequests.push({ authHeader, rangeHeader, len: body.length });
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(rangeHeader);
      if (!m) {
        res.writeHead(400).end('bad range');
        return;
      }
      const start = Number(m[1]);
      const end = Number(m[2]);
      const total = Number(m[3]);
      body.copy(received, start);
      if (end + 1 < total) {
        res.writeHead(308, { Range: `bytes=0-${end}` }).end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '1UploadedFileId123',
            name: 'sample.mp4',
            size: String(total),
            webViewLink: 'https://drive.google.com/file/d/1UploadedFileId123/view',
          }),
        );
      }
    });
  });

  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const uploadUrl = `http://127.0.0.1:${addr.port}/upload/drive/v3/files?uploadType=resumable&upload_id=mock`;
    const pyCode = buildColabVmResumableUploadPython({
      remotePath: sourceFile,
      uploadUrl,
      chunkBytes: 256 * 1024,
    });
    const pyFile = join(dir, 'uploader.py');
    await writeFile(pyFile, pyCode, 'utf8');

    const { stdout } = await execFileAsync('python3', [pyFile], { timeout: 15_000 });
    const markerLine = stdout
      .split(/\r?\n/u)
      .find((l) => l.trim().startsWith('MS_DRIVE_UPLOAD_RESULT:'));
    assert.ok(markerLine, `missing marker in stdout: ${stdout}`);
    const parsed = JSON.parse(markerLine.trim().slice('MS_DRIVE_UPLOAD_RESULT:'.length));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.fileId, '1UploadedFileId123');
    assert.equal(parsed.size, totalBytes);
    assert.equal(putRequests.length, 3);
    assert.equal(putRequests[0].len, 256 * 1024);
    assert.equal(putRequests[1].len, 256 * 1024);
    assert.equal(putRequests[2].len, 88 * 1024);
    for (const r of putRequests) {
      assert.equal(r.authHeader, '', 'PUT to resumable URI must NOT send Authorization header');
    }
    assert.equal(received.equals(expectedBuf), true);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ColabIdleTracker enforces 2-check confirmation, resets on BUSY, and triggers auto-stop', () => {
  const tracker = new ColabIdleTracker();
  const t0 = 1_000_000;
  const sIdle = [{ name: 'h3-studio', endpoint: 'm-s-h3', status: 'IDLE', isOrphan: false }];

  const r1 = tracker.observe(sIdle, { now: t0, idleWarnMinutes: 15, idleAutoStopMinutes: 30 });
  assert.equal(r1.sessions[0].idleMinutes, 0);
  assert.equal(r1.sessions[0].idleWarned, false);
  assert.equal(r1.autoStopTargets.length, 0);

  const r2 = tracker.observe(sIdle, { now: t0 + 16 * 60_000, idleWarnMinutes: 15, idleAutoStopMinutes: 30 });
  assert.equal(r2.sessions[0].idleMinutes, 16);
  assert.equal(r2.sessions[0].idleWarned, true);
  assert.equal(r2.autoStopTargets.length, 0);

  const r3 = tracker.observe(sIdle, { now: t0 + 31 * 60_000, idleWarnMinutes: 15, idleAutoStopMinutes: 30 });
  assert.equal(r3.autoStopTargets.length, 1);
  assert.equal(r3.autoStopTargets[0].target, 'h3-studio');

  // BUSY resets idle duration
  const rBusy = tracker.observe(
    [{ name: 'h3-studio', endpoint: 'm-s-h3', status: 'BUSY', isOrphan: false }],
    { now: t0 + 32 * 60_000, idleWarnMinutes: 15, idleAutoStopMinutes: 30 },
  );
  assert.equal(rBusy.sessions[0].idleMinutes, 0);
  assert.equal(rBusy.sessions[0].idleWarned, false);
  assert.equal(rBusy.autoStopTargets.length, 0);
});

test('inspectColabRuntimeBeforeStop parses large weights and recent media outputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-inspect-'));
  try {
    const mockBin = join(dir, 'colab-inspect-mock.mjs');
    await writeFile(
      mockBin,
      [
        'console.log("MS_COLAB_INSPECT:" + JSON.stringify({',
        '  hasLargeWeights: true,',
        '  localModelBytes: 42949672960,',
        '  largeWeightCount: 2,',
        '  largeWeightSample: [{ path: "/content/models/h3.safetensors", size: 21474836480 }],',
        '  recentOutputs: [{ path: "/content/outputs/bball.mp4", size: 12000000 }],',
        '  totalContentBytes: 43000000000',
        '}));',
      ].join('\n'),
      'utf8',
    );
    await chmod(mockBin, 0o755);
    const mgr = { resolveExecutable: async () => ({ executable: mockBin }) };
    const res = await inspectColabRuntimeBeforeStop(mgr, { session: 'h3-studio' });
    assert.equal(res.ok, true);
    assert.equal(res.hasLargeWeights, true);
    assert.equal(res.largeWeightCount, 2);
    assert.equal(res.recentOutputs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('trigger-hook injects [Colab Quick Presets] on SessionStart even under native Orchestrator', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-hook-'));
  const hookScript = resolve('plugin/scripts/trigger-hook.mjs');
  try {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({
        triggerMode: 'keywords',
        orchestratorYield: { keywords: true, global: true },
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true }],
        colabMonitor: {
          enabled: true,
          authMode: 'oauth2',
          lowBalanceThreshold: 0,
          driveDirectUpload: { enabled: true, folderId: '1AbCdEfGhIjKlMnOp' },
          presets: [
            {
              id: 'h3',
              name: 'MiniMax H3 Video',
              enabled: true,
              keywords: ['用h3', 'minimax h3'],
              accelerator: 'G4',
              highMem: false,
              autoFallback: true,
              fallbackChain: [
                { accelerator: 'H100', highMem: false },
                { accelerator: 'A100', highMem: true },
              ],
              lifecycle: 'persistent',
              sessionName: 'h3-studio',
              confirmBeforeStart: true,
              confirmSavePathBeforeRun: true,
              autoSaveEveryRound: true,
              outputMode: 'drive_resumable',
              driveFolderId: '1AbCdEfGhIjKlMnOp',
              taskPrompt: 'Use FP8 weights',
            },
          ],
        },
      }),
      'utf8',
    );

    const payload = JSON.stringify({
      hookEventName: 'SessionStart',
      modelName: 'Orchestrator (Neon)',
    });
    const out = await new Promise((resolveOut, rejectOut) => {
      const child = execFile(
        process.execPath,
        [hookScript],
        {
          env: {
            ...process.env,
            MODEL_SCHEDULER_DATA_DIR: dir,
            MODEL_SCHEDULER_DEPTH: '0',
          },
          timeout: 5000,
        },
        (err, stdout) => (err ? rejectOut(err) : resolveOut(stdout)),
      );
      child.stdin.end(payload);
    });
    const parsed = JSON.parse(String(out));
    const msg = parsed.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(msg.includes('[Colab Quick Presets]'), `missing presets header in: ${msg}`);
    assert.ok(msg.includes('MiniMax H3 Video'));
    assert.ok(msg.includes('--gpu G4'));
    assert.ok(msg.includes('fallback=auto(H100 -> A100 --high-mem)'));
    assert.ok(msg.includes('confirmSavePath=true'));
    assert.ok(msg.includes('autoSaveEveryRound=true'));
    assert.ok(msg.includes('h3-studio'));
    assert.ok(msg.includes('colab-drive-upload.mjs'));

    // Disabled colabMonitor emits empty output
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ triggerMode: 'keywords', colabMonitor: { enabled: false, presets: [] } }),
      'utf8',
    );
    const outDisabled = await new Promise((resolveOut, rejectOut) => {
      const child = execFile(
        process.execPath,
        [hookScript],
        { env: { ...process.env, MODEL_SCHEDULER_DATA_DIR: dir, MODEL_SCHEDULER_DEPTH: '0' }, timeout: 5000 },
        (err, stdout) => (err ? rejectOut(err) : resolveOut(stdout)),
      );
      child.stdin.end(payload);
    });
    assert.deepEqual(JSON.parse(String(outDisabled)), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new Colab inspect and Drive tools are isolated strictly to app surface', async () => {
  const newTools = [
    'app_colab_inspect_before_stop',
    'app_colab_drive_status',
    'app_colab_upload_to_drive',
    'app_export_colab_presets',
    'app_import_colab_presets',
  ];
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-drive-mcp-'));
  try {
    const appSrv = await createSchedulerServer({ dataDir: dir, hostSurface: 'app' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    const appClient = new Client({ name: 'test-app', version: '1.0.0' });
    await Promise.all([appSrv.server.connect(t1), appClient.connect(t2)]);
    const appNames = (await appClient.listTools()).tools.map((t) => t.name);
    for (const tool of newTools) assert.ok(appNames.includes(tool), `app missing ${tool}`);

    // Active-run lock guards app_import_colab_presets
    appSrv.router.activeRuns.set('run-lock-colab-import', { id: 'run-lock-colab-import', stage: 'plan', startedAt: Date.now(), branches: [] });
    try {
      const lockedRes = await appClient.callTool({
        name: 'app_import_colab_presets',
        arguments: { jsonText: JSON.stringify([{ name: 'Locked', keywords: ['lock'], accelerator: 'CPU' }]) },
      });
      assert.equal(lockedRes.isError, true);
      assert.equal(lockedRes.structuredContent.code, 'CONFIG_LOCKED_WHILE_RUNNING');
    } finally {
      appSrv.router.activeRuns.delete('run-lock-colab-import');
    }

    await appClient.close();
    await appSrv.server.close();

    for (const surface of ['cli', 'ide']) {
      const s = await createSchedulerServer({ dataDir: dir, hostSurface: surface });
      const [c1, c2] = InMemoryTransport.createLinkedPair();
      const cl = new Client({ name: `test-${surface}`, version: '1.0.0' });
      await Promise.all([s.server.connect(c1), cl.connect(c2)]);
      const names = (await cl.listTools()).tools.map((t) => t.name);
      for (const tool of newTools) assert.equal(names.includes(tool), false, `${surface} must omit ${tool}`);
      await cl.close();
      await s.server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('isColabCapacityUnavailableError and createColabRuntime opt-in multi-tier fallback', async () => {
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'query_failed', error: 'Allocation refused (precondition failed).' }), true);
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'query_failed', error: 'Backend rejected accelerator G4.' }), true);
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'query_failed', error: 'capacity for this runtime may be temporarily unavailable' }), true);
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'timeout', timedOut: true, error: 'Timed out' }), false);
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'not_logged_in', error: 'Allocation refused' }), false);
  assert.equal(isColabCapacityUnavailableError({ ok: false, errorCode: 'auth_failed', error: 'HTTP 401' }), false);

  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-fb-'));
  try {
    const mockBin = join(dir, 'colab-fb-mock.mjs');
    await writeFile(
      mockBin,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("G4")) { console.error("[colab] Allocation refused (precondition failed)."); process.exit(1); }',
        'if (args.includes("H100")) { console.error("[colab] Backend returned HTTP 503: capacity for this runtime may be temporarily unavailable."); process.exit(1); }',
        'if (args.includes("A100") && args.includes("--high-mem")) { console.log("CREATED:" + args.join(" ")); process.exit(0); }',
        'console.error("EOFError: EOF when reading a line");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    await chmod(mockBin, 0o755);
    const mgr = { resolveExecutable: async () => ({ executable: mockBin }) };

    // autoFallback OFF: stops after 1 attempt
    const offRes = await createColabRuntime(mgr, {
      session: 'h3-studio',
      accelerator: 'G4',
      autoFallback: false,
      fallbackChain: [{ accelerator: 'H100' }, { accelerator: 'A100', highMem: true }],
    });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.attempts.length, 1);
    assert.equal(offRes.fellBack, false);

    // autoFallback ON: G4 -> H100 -> A100 --high-mem succeeds
    const onRes = await createColabRuntime(mgr, {
      session: 'h3-studio',
      accelerator: 'G4',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'H100' }, { accelerator: 'A100', highMem: true }],
    });
    assert.equal(onRes.ok, true);
    assert.equal(onRes.fellBack, true);
    assert.equal(onRes.selectedAccelerator, 'A100');
    assert.equal(onRes.selectedHighMem, true);
    assert.equal(onRes.attempts.length, 3);

    // Does NOT fall back on not_logged_in even when autoFallback is ON
    const authRes = await createColabRuntime(mgr, {
      session: 'h3-studio',
      accelerator: 'T4',
      autoFallback: true,
      fallbackChain: [{ accelerator: 'A100', highMem: true }],
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.errorCode, 'not_logged_in');
    assert.equal(authRes.attempts.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SchedulerStore exports and imports standalone Colab preset JSON (envelope, array, single, merge, replace)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-json-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.updateColabMonitor({
      enabled: true,
      presets: [
        {
          id: 'p-base',
          name: 'Base Preset',
          keywords: ['base'],
          accelerator: 'T4',
          lifecycle: 'persistent',
          outputMode: 'local_download',
        },
      ],
    });

    const exported = store.exportColabPresets(PLUGIN_VERSION);
    assert.equal(exported.format, COLAB_PRESETS_EXPORT_FORMAT);
    assert.equal(exported.presets.length, 1);

    const exportedOne = store.exportColabPresets(PLUGIN_VERSION, { presetId: 'p-base' });
    assert.equal(exportedOne.presets.length, 1);
    assert.throws(() => store.exportColabPresets(PLUGIN_VERSION, { presetId: 'missing' }));

    // Merge updates matching id and appends new preset
    const mergeRes = await store.importColabPresets(
      {
        format: COLAB_PRESETS_EXPORT_FORMAT,
        presets: [
          {
            id: 'p-base',
            name: 'Base Updated',
            keywords: ['base-v2'],
            accelerator: 'L4',
            lifecycle: 'persistent',
            outputMode: 'drive_resumable',
          },
          {
            id: 'p-h3',
            name: 'MiniMax H3 Video',
            keywords: ['用h3'],
            accelerator: 'G4',
            autoFallback: true,
            fallbackChain: [{ accelerator: 'H100' }, { accelerator: 'A100', highMem: true }],
            lifecycle: 'persistent',
            sessionName: 'h3-studio',
            confirmSavePathBeforeRun: true,
            autoSaveEveryRound: true,
            outputMode: 'drive_resumable',
          },
        ],
      },
      { mode: 'merge' },
    );
    assert.equal(mergeRes.updatedCount, 1);
    assert.equal(mergeRes.addedCount, 1);
    assert.equal(mergeRes.totalCount, 2);

    // Replace with bare single preset object
    const repRes = await store.importColabPresets(
      JSON.stringify({ name: 'Solo', keywords: ['solo'], accelerator: 'CPU' }),
      { mode: 'replace' },
    );
    assert.equal(repRes.totalCount, 1);
    assert.equal(repRes.presets[0].name, 'Solo');

    // Reject secret fragments and path traversal
    await assert.rejects(() =>
      store.importColabPresets([{ name: 'Bad', taskPrompt: 'sk-secret1234567890abcdef' }]),
    );
    await assert.rejects(() =>
      store.importColabPresets([{ name: 'Bad', localOutputDir: '../etc' }]),
    );
    await assert.rejects(() =>
      store.importColabPresets({ format: 'wrong-format', presets: [] }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('findColabPresetKeywordConflict and store validation reject cross-preset keyword conflicts and duplicate IDs', async () => {
  // Same-preset substring overlap is allowed
  assert.equal(
    findColabPresetKeywordConflict([
      { id: 'p-a', name: 'Video A', keywords: ['use video', 'video studio'] },
      { id: 'p-b', name: 'Image B', keywords: ['use image', 'image gen'] },
    ]),
    null,
  );

  // Cross-preset exact duplicate (case-insensitive)
  const exact = findColabPresetKeywordConflict([
    { id: 'p-a', name: 'Video A', keywords: ['Run Task'] },
    { id: 'p-b', name: 'Image B', keywords: ['run task'] },
  ]);
  assert.equal(exact?.type, 'exact');
  assert.equal(exact?.keyword, 'Run Task');
  assert.equal(exact?.presetA, 'Video A');
  assert.equal(exact?.presetB, 'Image B');

  // Cross-preset substring overlap
  const overlap = findColabPresetKeywordConflict([
    { id: 'p-a', name: 'Video A', keywords: ['minimax h3'] },
    { id: 'p-b', name: 'Other B', keywords: ['h3'] },
  ]);
  assert.equal(overlap?.type, 'overlap');
  assert.equal(overlap?.keywordA, 'minimax h3');
  assert.equal(overlap?.keywordB, 'h3');

  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-conflict-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.updateColabMonitor({
      enabled: true,
      presets: [
        {
          id: 'p-a',
          name: 'Alpha',
          keywords: ['use alpha', 'alpha video'],
          accelerator: 'A100',
          lifecycle: 'persistent',
          outputMode: 'drive_resumable',
        },
      ],
    });

    // Reject duplicate explicit IDs inside import JSON
    await assert.rejects(
      () =>
        store.importColabPresets([
          { id: 'dup-1', name: 'One', keywords: ['one'], accelerator: 'CPU' },
          { id: 'dup-1', name: 'Two', keywords: ['two'], accelerator: 'CPU' },
        ]),
      /Duplicate preset ID in import JSON: "dup-1"\./u,
    );

    // Reject merge keyword conflict (exact) and keep config intact
    await assert.rejects(
      () =>
        store.importColabPresets(
          [{ id: 'p-b', name: 'Beta', keywords: ['USE ALPHA'], accelerator: 'L4' }],
          { mode: 'merge' },
        ),
      /Colab preset keyword conflict: "use alpha" is used by both "Alpha" and "Beta"\./u,
    );
    assert.equal(store.config.colabMonitor.presets.length, 1);

    // Reject merge keyword overlap (substring) and keep config intact
    await assert.rejects(
      () =>
        store.importColabPresets(
          [{ id: 'p-b', name: 'Beta', keywords: ['alpha'], accelerator: 'L4' }],
          { mode: 'merge' },
        ),
      /Colab preset keyword overlap: "use alpha" \(Alpha\) conflicts with "alpha" \(Beta\)\./u,
    );
    assert.equal(store.config.colabMonitor.presets.length, 1);

    // Same-ID update in merge mode is allowed (does not conflict with its own old keywords)
    const updRes = await store.importColabPresets(
      [{ id: 'p-a', name: 'Alpha v2', keywords: ['use alpha', 'alpha'], accelerator: 'A100' }],
      { mode: 'merge' },
    );
    assert.equal(updRes.updatedCount, 1);
    assert.equal(updRes.totalCount, 1);

    // updateColabMonitor rejects duplicate IDs and keyword overlaps
    await assert.rejects(
      () =>
        store.updateColabMonitor({
          presets: [
            { id: 'x1', name: 'X1', keywords: ['foo'] },
            { id: 'x1', name: 'X2', keywords: ['bar'] },
          ],
        }),
      /Duplicate preset ID in import JSON: "x1"\./u,
    );
    await assert.rejects(
      () =>
        store.updateColabMonitor({
          presets: [
            { id: 'x1', name: 'X1', keywords: ['run beta'] },
            { id: 'x2', name: 'X2', keywords: ['beta'] },
          ],
        }),
      /Colab preset keyword overlap:/u,
    );

    // importSafeConfig rejects keyword conflict too
    const safeExport = store.exportSafeConfig(PLUGIN_VERSION);
    safeExport.config.colabMonitor = {
      ...safeExport.config.colabMonitor,
      enabled: true,
      presets: [
        { id: 's1', name: 'S1', keywords: ['gamma'], accelerator: 'CPU' },
        { id: 's2', name: 'S2', keywords: ['use gamma'], accelerator: 'CPU' },
      ],
    };
    await assert.rejects(
      () => store.importSafeConfig(safeExport, { currentPluginVersion: PLUGIN_VERSION }),
      /Colab preset keyword overlap:/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Verify zh translation of all 3 conflict errors
  const zhExact = translateServerMessage(
    'zh',
    'Colab preset keyword conflict: "use h3" is used by both "Preset A" and "Preset B".',
  );
  assert.ok(zhExact.includes('触发关键词冲突') && zhExact.includes('use h3') && zhExact.includes('Preset A') && zhExact.includes('Preset B'));

  const zhOverlap = translateServerMessage(
    'zh',
    'Colab preset keyword overlap: "minimax h3" (Preset A) conflicts with "h3" (Preset B).',
  );
  assert.ok(zhOverlap.includes('触发关键词重叠') && zhOverlap.includes('minimax h3') && zhOverlap.includes('h3'));

  const zhDup = translateServerMessage('zh', 'Duplicate preset ID in import JSON: "dup-1".');
  assert.ok(zhDup.includes('重复的配置组 ID') && zhDup.includes('dup-1'));

  // Verify UI replaced H3 template button with universal AI template copy button
  const appSrc = await readUiAppSource();
  assert.equal(appSrc.includes('btn-colab-preset-copy-ai-template'), true);
  assert.equal(appSrc.includes('buildColabPresetAiTemplate'), true);
  assert.equal(appSrc.includes('btn-colab-preset-template-h3'), false);
  assert.equal(appSrc.includes('createH3ColabPresetDraft'), false);
});

test('Option A Colab Sub-Tab Workbench and normalized CSS design system invariants', async () => {
  const [appSrc, cssSrc] = await Promise.all([
    readUiAppSource(),
    readUiStylesSource(),
  ]);

  // Option A sub-tab structure
  for (const token of [
    'data-colab-subtab="runtime"',
    'data-colab-subtab="presets"',
    'data-colab-subtab="files"',
    'class="subtab-pills"',
    'class="preset-editor"',
    'class="form-grid-2"',
    'class="form-grid-3"',
    'class="toggle-section"',
    'class="account-bar"',
  ]) {
    assert.equal(appSrc.includes(token), true, `src/ui/app.js missing ${token}`);
  }

  // Only dynamic progress-bar width inline styles may remain in src/ui/app.js
  const styleMatches = appSrc.match(/style="[^"]*"/gu) || [];
  assert.ok(styleMatches.length <= 3, `expected <= 3 dynamic inline styles, found ${styleMatches.length}: ${styleMatches.join(', ')}`);
  for (const m of styleMatches) {
    assert.match(m, /^style="width:\$\{[^}]+\}%"$/u, `unexpected static inline style: ${m}`);
  }

  // CSS design system tokens & layout classes
  for (const cssToken of [
    '--space-1:',
    '--space-2:',
    '--space-3:',
    '--space-4:',
    '.slot-list',
    '.form-grid-2',
    '.form-grid-3',
    '.form-grid-4',
    '.subtab-pills',
    '.preset-editor',
    '.toggle-section',
    '.account-bar',
  ]) {
    assert.equal(cssSrc.includes(cssToken), true, `src/ui/styles.css missing ${cssToken}`);
  }

  // Prevent TDZ crash in renderColabTab() and stale hidden #tab-colab in render()
  const colabFnStart = appSrc.indexOf('function renderColabTab()');
  assert.ok(colabFnStart > -1, 'renderColabTab missing');
  const colabFnSlice = appSrc.slice(colabFnStart, colabFnStart + 25000);
  const driveDeclIdx = colabFnSlice.indexOf('const driveStatus = uiState.colabDriveStatus;');
  const driveUseIdx = colabFnSlice.indexOf('const filesPillBadge = driveStatus?.ok');
  assert.ok(driveDeclIdx > -1 && driveUseIdx > -1 && driveDeclIdx < driveUseIdx, 'driveStatus must be declared before filesPillBadge in renderColabTab()');

  const renderFnStart = appSrc.indexOf('function render({ preserveView = false');
  assert.ok(renderFnStart > -1, 'render() missing');
  const renderFnSlice = appSrc.slice(renderFnStart, renderFnStart + 1200);
  assert.ok(renderFnSlice.includes('syncColabTabVisibility();'), 'render() must call syncColabTabVisibility()');
});

test('packages/ui/src/controller.js imports all 10 modular tab files under packages/ui/src/tabs/', async () => {
  assert.equal(UI_TAB_MODULE_FILES.length, 10);
  const entrySrc = await readFile(resolve('packages/ui/src/controller.js'), 'utf8');
  for (const rel of UI_TAB_MODULE_FILES) {
    assert.equal(existsSync(resolve(rel)), true, `missing tab module ${rel}`);
    const base = rel.replace('packages/ui/src/', './');
    assert.equal(entrySrc.includes(base), true, `packages/ui/src/controller.js must import ${base}`);
  }

  // Ensure Google Drive ADC login command includes required cloud-platform + drive.file scopes
  const colabTabSrc = await readFile(resolve('packages/ui/src/tabs/colab.js'), 'utf8');
  for (const scope of [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/drive.file',
  ]) {
    assert.equal(COLAB_DRIVE_LOGIN_CMD.includes(scope), true, `COLAB_DRIVE_LOGIN_CMD missing ${scope}`);
    assert.equal(colabTabSrc.includes(scope), true, `src/ui/tabs/colab.js missing ${scope}`);
  }
  assert.equal(
    COLAB_DRIVE_LOGIN_CMD.includes('--scopes="openid,'),
    true,
    'COLAB_DRIVE_LOGIN_CMD must quote --scopes="..." for Windows PowerShell compatibility',
  );
  assert.equal(
    colabTabSrc.includes('formatRunnableColabCmd'),
    true,
    'src/ui/tabs/colab.js must format absolute Colab CLI command when outside PATH',
  );

  // Ensure Drive auto-detection hooks & separate-account UI strings are wired across UI sources
  const fullUiSrc = await readUiAppSource();
  for (const token of [
    'fetchColabDriveStatus',
    'armColabDriveAuthWatch',
    'ensureColabDriveAuthPolling',
    'stopColabDriveAuthPolling',
    'data-colab-drive-login-cmd="1"',
    'colabDriveAccountLabel',
    'colabDriveSeparateAccountHint',
    'colabDriveQuotaProjectDetected',
  ]) {
    assert.equal(fullUiSrc.includes(token), true, `UI sources missing ${token}`);
  }

  // Ensure Drive auto-refresh resumes on visibilitychange, uses deferOrRenderForTabs, and preserves watch window
  const controllerSrc = await readFile(resolve('packages/ui/src/controller.js'), 'utf8');
  assert.ok(controllerSrc.includes('function ensureColabDriveAuthPolling()'), 'controller.js must define ensureColabDriveAuthPolling()');
  assert.ok(controllerSrc.includes('stopColabDriveAuthPolling({ resetWindow: false })'), 'controller.js must preserve Drive watch window across document.hidden');
  assert.ok(controllerSrc.includes('deferOrRenderForTabs([\'colab\'])'), 'fetchColabDriveStatus must defer background renders during form edits');
  assert.ok(controllerSrc.includes('colabDriveLastFocusCheckAtMs'), 'Drive focus refresh must use independent throttle');
  const visIdx = controllerSrc.indexOf('addDocListener("visibilitychange"');
  const visSlice = controllerSrc.slice(visIdx, visIdx + 600);
  assert.ok(visSlice.includes('ensureColabDriveAuthPolling();'), 'visibilitychange must resume Drive auth polling');
  assert.ok(colabTabSrc.includes('armColabDriveAuthWatch();'), 'colab files subtab entry must arm Drive auth watch');
});

test('buildGcloudEnv preserves custom ADC vars and getAdcDriveStatus passes abort signal', async () => {
  const env = buildGcloudEnv({
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-should-strip',
    GOOGLE_APPLICATION_CREDENTIALS: '/custom/adc.json',
    GOOGLE_CLOUD_QUOTA_PROJECT: 'my-gcp-project',
  });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, '/custom/adc.json');
  assert.equal(env.GOOGLE_CLOUD_QUOTA_PROJECT, 'my-gcp-project');

  let seenSignal = null;
  const st = await getAdcDriveStatus({
    gcloudRunner: async (args) => {
      if (args[2] === 'print-access-token') return { ok: true, stdout: 'ya29.test-token\n', stderr: '' };
      return { ok: true, stdout: 'my-gcp-project\n', stderr: '' };
    },
    fetchImpl: async (_url, init) => {
      seenSignal = init?.signal || null;
      return new Response(
        JSON.stringify({
          scope: 'openid https://www.googleapis.com/auth/drive.file',
          email: 'drive-user@example.com',
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(st.ok, true);
  assert.equal(st.email, 'drive-user@example.com');
  assert.ok(seenSignal instanceof AbortSignal, 'tokeninfo fetch must pass an AbortSignal timeout');
});

test('importSafeConfig preserves local Colab settings when importing legacy or empty-Colab backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ms-colab-backup-preserve-'));
  try {
    const store = new SchedulerStore(dir);
    await store.init();
    await store.updateColabMonitor({
      enabled: true,
      driveDirectUpload: {
        enabled: true,
        quotaProject: 'my-gcp-project',
        folderId: '1AbCdEfGhIjKlMnOp',
        folderName: 'CustomOutputs',
      },
      presets: [
        {
          id: 'keep-me',
          name: 'Saved Preset',
          keywords: ['run saved preset'],
          accelerator: 'L4',
          lifecycle: 'persistent',
          sessionName: 'saved-sess',
          outputMode: 'drive_resumable',
        },
      ],
    });

    // 1. Legacy backup omitting colabMonitor completely preserves everything
    const legacyBackup = store.exportSafeConfig(PLUGIN_VERSION);
    delete legacyBackup.config.colabMonitor;
    const afterLegacy = await store.importSafeConfig(legacyBackup, { currentPluginVersion: PLUGIN_VERSION });
    assert.equal(afterLegacy.colabMonitor.enabled, true);
    assert.equal(afterLegacy.colabMonitor.presets.length, 1);
    assert.equal(afterLegacy.colabMonitor.presets[0].id, 'keep-me');
    assert.equal(afterLegacy.colabMonitor.driveDirectUpload.enabled, true);
    assert.equal(afterLegacy.colabMonitor.driveDirectUpload.quotaProject, 'my-gcp-project');

    // 2. Backup with disabled empty colabMonitor preserves local presets and Drive config
    const emptyColabBackup = store.exportSafeConfig(PLUGIN_VERSION);
    emptyColabBackup.config.colabMonitor = {
      enabled: false,
      authMode: 'oauth2',
      lowBalanceThreshold: 0,
      idleWarnMinutes: 15,
      idleAutoStopMinutes: 0,
      driveDirectUpload: {
        enabled: false,
        quotaProject: '',
        folderId: '',
        folderName: 'Model_Scheduler_Colab_Outputs',
      },
      presets: [],
    };
    const afterEmpty = await store.importSafeConfig(emptyColabBackup, { currentPluginVersion: PLUGIN_VERSION });
    assert.equal(afterEmpty.colabMonitor.presets.length, 1);
    assert.equal(afterEmpty.colabMonitor.presets[0].id, 'keep-me');
    assert.equal(afterEmpty.colabMonitor.driveDirectUpload.enabled, true);
    assert.equal(afterEmpty.colabMonitor.driveDirectUpload.folderId, '1AbCdEfGhIjKlMnOp');

    // 3. Backup with explicit non-empty presets & active Drive config replaces cleanly
    const richBackup = store.exportSafeConfig(PLUGIN_VERSION);
    richBackup.config.colabMonitor = {
      ...richBackup.config.colabMonitor,
      enabled: true,
      driveDirectUpload: {
        enabled: true,
        quotaProject: 'next-gcp-project',
        folderId: '',
        folderName: 'NextFolder',
      },
      presets: [
        {
          id: 'new-preset',
          name: 'Imported Preset',
          keywords: ['use imported preset'],
          accelerator: 'A100',
          lifecycle: 'persistent',
          sessionName: 'imp-sess',
          outputMode: 'drive_resumable',
        },
      ],
    };
    const afterRich = await store.importSafeConfig(richBackup, { currentPluginVersion: PLUGIN_VERSION });
    assert.equal(afterRich.colabMonitor.presets.length, 1);
    assert.equal(afterRich.colabMonitor.presets[0].id, 'new-preset');
    assert.equal(afterRich.colabMonitor.driveDirectUpload.quotaProject, 'next-gcp-project');
    assert.equal(afterRich.colabMonitor.driveDirectUpload.folderName, 'NextFolder');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildColabVmResumableUploadPython recovers from HTTP 308 without Range without skipping chunks', async () => {
  const pyCode = buildColabVmResumableUploadPython({
    remotePath: '/content/sample.bin',
    uploadUrl: 'http://127.0.0.1:9999/upload',
    mimeType: 'application/octet-stream',
    chunkBytes: 256 * 1024,
  });
  assert.ok(pyCode.includes('_query_offset'), 'python uploader must query offset when 308 omits Range');

  // Execute end-to-end against a local loopback server when python3 is available
  let hasPython3 = false;
  try {
    await execFileAsync('python3', ['--version'], { timeout: 3000 });
    hasPython3 = true;
  } catch {
    hasPython3 = false;
  }
  if (!hasPython3) return;

  const dir = await mkdtemp(join(tmpdir(), 'ms-drive-py308-'));
  const payload = Buffer.alloc(600 * 1024, 0x42);
  const filePath = join(dir, 'sample.bin');
  await writeFile(filePath, payload);

  let received = Buffer.alloc(0);
  let injectedNoRange308 = false;
  let queryCount = 0;
  let putCount = 0;
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const cr = String(req.headers['content-range'] || '');
      if (cr.startsWith('bytes */')) {
        queryCount += 1;
        if (received.length === 0) {
          res.writeHead(308);
          res.end();
        } else {
          res.writeHead(308, { Range: `bytes=0-${received.length - 1}` });
          res.end();
        }
        return;
      }
      putCount += 1;
      const m = cr.match(/^bytes (\d+)-(\d+)\/(\d+)$/u);
      if (!m) {
        res.writeHead(400);
        res.end('bad range');
        return;
      }
      const start = Number(m[1]);
      const end = Number(m[2]);
      const total = Number(m[3]);
      if (!injectedNoRange308) {
        injectedNoRange308 = true;
        res.writeHead(308);
        res.end();
        return;
      }
      if (start !== received.length) {
        res.writeHead(409);
        res.end(`offset mismatch ${start} != ${received.length}`);
        return;
      }
      received = Buffer.concat([received, body]);
      if (end + 1 < total) {
        res.writeHead(308, { Range: `bytes=0-${end}` });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'file_308', name: 'sample.bin', size: String(total) }));
      }
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const py = buildColabVmResumableUploadPython({
      remotePath: filePath,
      uploadUrl: `http://127.0.0.1:${port}/upload`,
      mimeType: 'application/octet-stream',
      chunkBytes: 256 * 1024,
    });
    const pyPath = join(dir, 'upload.py');
    await writeFile(pyPath, py, 'utf8');
    await execFileAsync('python3', [pyPath], { timeout: 10000 });
    assert.equal(received.length, payload.length);
    assert.equal(received.equals(payload), true);
    assert.equal(queryCount, 1);
    assert.equal(putCount, 4);
  } finally {
    srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('colab files path badge is hidden when there are no named active sessions', async () => {
  const colabSrc = await readFile(join(process.cwd(), 'packages', 'ui', 'src', 'tabs', 'colab.js'), 'utf8');
  assert.match(
    colabSrc,
    /<h2 class="card-title">\$\{esc\(tr\('colabFilesTitle'\)\)\}<\/h2>\s*\$\{namedSessions\.length > 0 \? `<span class="badge badge-muted mono">\$\{esc\(uiState\.colabFilesPath \|\| '\/content'\)\}<\/span>` : ''\}/u,
  );
});

test('R1-P1-2: app_colab_create_runtime traces read selectedAccelerator and fellBack on host-service and AGY', async () => {
  const hostSrc = await readFile(join(process.cwd(), 'packages', 'core', 'src', 'host-service.mjs'), 'utf8');
  const agySrc = await readFile(join(process.cwd(), 'adapters', 'agy', 'src', 'index.mjs'), 'utf8');
  for (const [name, src] of [
    ['host-service.mjs', hostSrc],
    ['adapters/agy/src/index.mjs', agySrc],
  ]) {
    assert.doesNotMatch(src, /res\?\.accelerator\b/u, `${name} must not read non-existent res?.accelerator`);
    assert.match(src, /res\?\.selectedAccelerator/u, `${name} must read res?.selectedAccelerator`);
    assert.match(src, /res\?\.fellBack/u, `${name} must include res?.fellBack in stepDownApplied`);
  }
});
