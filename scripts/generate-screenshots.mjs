/**
 * Dev-only automated 2× Retina screenshot generator for Model_Scheduler GitHub READMEs.
 * Uses Node built-in http/WebSocket + local Google Chrome headless CDP (zero extra deps).
 * Reads the built `dist/plugin/ui/app.html` and injects an in-memory MCP App postMessage host mock.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(rootDir, 'docs', 'images');
const appHtmlPath = join(rootDir, 'dist', 'plugin', 'ui', 'app.html');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findChromeBinary() {
  for (const c of CHROME_CANDIDATES) {
    if (existsSync(c)) return c;
  }
  throw new Error('Google Chrome / Chromium not found. Set CHROME_PATH to a Chromium-based binary.');
}

function makeResetIso(offsetMs) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function buildMockPayload(lang, version) {
  const isZh = lang === 'zh';
  const nowIso = new Date().toISOString();
  return {
    state: {
      ok: true,
      pluginVersion: version,
      config: {
        schemaVersion: 2,
        uiLanguage: lang,
        providers: {
          agy: { id: 'agy', name: 'Antigravity', builtin: true, kind: 'subscription', cli: 'agy', enabled: true, defaultModel: '' },
          opencode: { id: 'opencode', name: 'OpenCode Go', kind: 'subscription', cli: 'opencode', enabled: true, defaultModel: '' },
          openai: { id: 'openai', name: 'OpenAI', kind: 'payg', cli: 'codex', enabled: true, wireApi: 'responses', defaultModel: '' },
          deepseek: { id: 'deepseek', name: 'DeepSeek', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'chat', defaultModel: '' },
          kimi: { id: 'kimi', name: 'Kimi Coding', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'anthropic', defaultModel: '' },
        },
        routing: {
          planMode: 'ensemble',
          implementMode: 'serial',
          maxParallel: 2,
          planConcurrency: 2,
          implementConcurrency: 2,
          plan: [
            { id: 'p1', providerId: 'agy', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon', enabled: true, effort: '' },
            { id: 'p2', providerId: 'openai', model: 'gpt-5.4', label: 'GPT-5.4 Planner', enabled: true, effort: 'high' },
            { id: 'p3', providerId: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek Reasoner', enabled: true, effort: 'high' },
          ],
          implement: [
            { id: 'i1', providerId: 'openai', model: 'gpt-5.4', label: 'Codex Implementer', enabled: true, effort: 'medium' },
            { id: 'i2', providerId: 'opencode', model: 'glm-5', label: 'OpenCode GLM-5', enabled: true, effort: 'medium' },
            { id: 'i3', providerId: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat', enabled: true, effort: 'medium' },
          ],
        },
        failover: {
          agyReservePercent: 5,
          rateLimitCooldownSec: 60,
          authFailCooldownSec: 1800,
          maxRetriesPerSlot: 1,
        },
        colabMonitor: {
          enabled: true,
          authMode: 'oauth2',
          lowBalanceThreshold: 20,
          idleWarnMinutes: 15,
          idleAutoStopMinutes: 0,
          driveDirectUpload: { enabled: true, folderName: 'ModelScheduler' },
          presets: isZh
            ? [
                {
                  id: 'preset-h3-img-draft',
                  name: 'MiniMax H3 图片快出（L1 草稿）',
                  keywords: ['用h3快速生图', '跑h3草稿图', 'use minimax-h3 img-draft'],
                  accelerator: 'L4',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-img-draft',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-img-draft',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'T4', highMem: true },
                    { accelerator: 'T4', highMem: false },
                  ],
                  taskPrompt: '用于快速出草稿看构图，完成后自动上传至 Google Drive。',
                },
                {
                  id: 'preset-h3-img-pro',
                  name: 'MiniMax H3 图片精修（L2 高清）',
                  keywords: ['用h3高清生图', '跑h3精修图', 'use minimax-h3 img-pro'],
                  accelerator: 'A100',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-img-pro',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-img-pro',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'G4', highMem: false },
                    { accelerator: 'L4', highMem: false },
                  ],
                  taskPrompt: '用于高清图片精修输出，完成后自动上传至 Google Drive。',
                },
                {
                  id: 'preset-h3-vid-preview',
                  name: 'MiniMax H3 视频预览（L3 分镜）',
                  keywords: ['用h3视频预览', '跑h3分镜视频', 'use minimax-h3 vid-preview'],
                  accelerator: 'A100',
                  highMem: true,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-vid-preview',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-vid-preview',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'A100', highMem: false },
                    { accelerator: 'G4', highMem: false },
                  ],
                  taskPrompt: '用于视频分镜快速预览，完成后自动上传至 Google Drive。',
                },
                {
                  id: 'preset-h3-vid-master',
                  name: 'MiniMax H3 视频成片（L4 旗舰）',
                  keywords: ['用h3高清视频', '跑h3成片视频', 'use minimax-h3 vid-master'],
                  accelerator: 'H100',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-vid-master',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-vid-master',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'A100', highMem: true },
                    { accelerator: 'A100', highMem: false },
                    { accelerator: 'L4', highMem: false },
                  ],
                  taskPrompt: '用于旗舰级高清视频成片渲染，完成后自动上传至 Google Drive。',
                },
              ]
            : [
                {
                  id: 'preset-h3-img-draft',
                  name: 'MiniMax H3 Quick Image (L1 Draft)',
                  keywords: ['h3 quick image', 'h3 draft image', 'use minimax-h3 img-draft'],
                  accelerator: 'L4',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-img-draft',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-img-draft',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'T4', highMem: true },
                    { accelerator: 'T4', highMem: false },
                  ],
                  taskPrompt: 'Use for quick composition drafts and automatically save outputs to Google Drive.',
                },
                {
                  id: 'preset-h3-img-pro',
                  name: 'MiniMax H3 Image Polish (L2 HD)',
                  keywords: ['h3 hd image', 'h3 polish image', 'use minimax-h3 img-pro'],
                  accelerator: 'A100',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-img-pro',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-img-pro',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'G4', highMem: false },
                    { accelerator: 'L4', highMem: false },
                  ],
                  taskPrompt: 'Use for high-resolution image polishing and automatically save outputs to Google Drive.',
                },
                {
                  id: 'preset-h3-vid-preview',
                  name: 'MiniMax H3 Video Preview (L3 Storyboard)',
                  keywords: ['h3 video preview', 'h3 storyboard video', 'use minimax-h3 vid-preview'],
                  accelerator: 'A100',
                  highMem: true,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-vid-preview',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-vid-preview',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'A100', highMem: false },
                    { accelerator: 'G4', highMem: false },
                  ],
                  taskPrompt: 'Use for video storyboard previews and automatically save outputs to Google Drive.',
                },
                {
                  id: 'preset-h3-vid-master',
                  name: 'MiniMax H3 Final Video (L4 Flagship)',
                  keywords: ['h3 hd video', 'h3 final video', 'use minimax-h3 vid-master'],
                  accelerator: 'H100',
                  highMem: false,
                  lifecycle: 'persistent',
                  sessionName: 'mm-h3-vid-master',
                  outputMode: 'drive_resumable',
                  localOutputDir: 'outputs/h3-vid-master',
                  driveFolderId: '',
                  confirmBeforeStart: true,
                  confirmSavePathBeforeRun: true,
                  autoFallback: true,
                  autoSaveEveryRound: true,
                  enabled: true,
                  fallbackChain: [
                    { accelerator: 'A100', highMem: true },
                    { accelerator: 'A100', highMem: false },
                    { accelerator: 'L4', highMem: false },
                  ],
                  taskPrompt: 'Use for flagship high-resolution final video renders and automatically save outputs to Google Drive.',
                },
              ],
        },
        cliPaths: {},
        preferHomebrew: true,
        logging: { enabled: true, level: 'info', retentionHours: 72 },
        triggerMode: 'keywords',
        triggers: [{ id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true }],
      },
      keys: {
        openai: [{ id: 'k-oai-1', label: 'Primary', masked: 'sk-***demo', enabled: true, status: 'healthy', successCount: 28, failCount: 0, lastLatencyMs: 412 }],
        deepseek: [{ id: 'k-ds-1', label: 'Primary', masked: 'sk-***demo', enabled: true, status: 'healthy', successCount: 41, failCount: 0, lastLatencyMs: 285 }],
        kimi: [{ id: 'k-km-1', label: 'Primary', masked: 'sk-***demo', enabled: true, status: 'healthy', successCount: 16, failCount: 0, lastLatencyMs: 360 }],
        opencode: [{ id: 'k-oc-1', label: 'Go Key', masked: 'oc-***demo', enabled: true, status: 'healthy', successCount: 19, failCount: 0, lastLatencyMs: 340 }],
      },
      balanceAuth: {},
      clis: {
        agy: { id: 'agy', installed: true, inPath: true, version: '1.6.5', checkedAt: nowIso },
        codex: { id: 'codex', installed: true, inPath: true, version: '0.42.0', checkedAt: nowIso },
        claude: { id: 'claude', installed: true, inPath: true, version: '1.2.0', checkedAt: nowIso },
        opencode: { id: 'opencode', installed: true, inPath: true, version: '0.8.0', checkedAt: nowIso },
        dsh: { id: 'dsh', installed: true, inPath: true, version: '0.4.0-rc.1', checkedAt: nowIso },
        colab: { id: 'colab', installed: true, inPath: true, optional: true, version: '0.5.0', checkedAt: nowIso },
      },
      homebrewAvailable: true,
      agyQuota: {
        ok: true,
        fetchedAt: nowIso,
        groups: [
          {
            group: 'Gemini Models',
            minRemainingPercent: 86,
            windows: [
              { window: '5h', remainingPercent: 86, resetAt: makeResetIso((3 * 60 + 31) * 60_000) },
              { window: 'weekly', remainingPercent: 92, resetAt: makeResetIso((4 * 24 + 12) * 3600_000) },
            ],
          },
          {
            group: 'Claude and GPT Models',
            minRemainingPercent: 72,
            windows: [
              { window: '5h', remainingPercent: 72, resetAt: makeResetIso((2 * 60 + 13) * 60_000) },
              { window: 'weekly', remainingPercent: 81, resetAt: makeResetIso(4 * 24 * 3600_000) },
            ],
          },
        ],
      },
      opencodeQuota: {
        ok: true,
        fetchedAt: nowIso,
        windows: [
          { id: 'rolling', remainingPercent: 88, resetsAt: makeResetIso((4 * 60 + 7) * 60_000) },
          { id: 'weekly', remainingPercent: 74, resetsAt: makeResetIso((3 * 24 + 10) * 3600_000) },
          { id: 'monthly', remainingPercent: 69, resetsAt: makeResetIso((17 * 24 + 2) * 3600_000) },
        ],
      },
      colabQuota: {
        ok: true,
        fetchedAt: nowIso,
        balance: 1420.5,
        rateHourly: 8.8,
        assignmentsCount: 1,
        estimatedHoursRemaining: 161.4,
      },
      providerQuotas: {
        openai: {
          ok: true,
          providerId: 'openai',
          name: 'OpenAI',
          checkedAt: nowIso,
          summary: { currency: 'USD', remaining: 24.8, used: 15.2, total: 40.0, remainingPercent: 62 },
        },
        deepseek: {
          ok: true,
          providerId: 'deepseek',
          name: 'DeepSeek',
          checkedAt: nowIso,
          summary: { currency: 'USD', remaining: 18.4, used: 6.6, total: 25.0, remainingPercent: 74 },
        },
        kimi: {
          ok: true,
          providerId: 'kimi',
          name: 'Kimi Coding',
          checkedAt: nowIso,
          summary: { currency: '%', remaining: 91, used: 9, total: 100, remainingPercent: 91 },
        },
      },
      cooldowns: {},
      activeRun: null,
      activeRuns: [],
      runs: [],
      updaterStatus: {
        installChannel: { managed: false, mode: 'local', source: 'local' },
        lastCheck: { status: 'up_to_date', hasUpdate: false, latestVersion: version, currentVersion: version },
        job: { state: 'idle', restartRequired: false, targetVersion: null, log: '' },
        effectiveRepo: 'EncoTime/Model_Scheduler',
      },
      maxTriggerCount: 20,
      providerTemplates: [],
      wireApiOptions: [],
    },
    colabOverview: {
      ok: true,
      whoami: { ok: true, email: 'demo-user@example.com' },
      sessions: [
        {
          name: 'render-studio',
          endpoint: 'm-s-demo1234',
          hardware: 'G4',
          shape: 'Standard',
          status: 'running',
          startedAtMs: Date.now() - 42 * 60_000,
          startedAtSource: 'session_created',
          consumedCu: 4.55,
          consumedCuMode: 'estimated',
        },
      ],
    },
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true });
      this.ws.addEventListener('error', (e) => rej(e.error || new Error('CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchChrome(chromeBin, userDataDir) {
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools URL')), 15_000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/u.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}: ${buf.slice(0, 300)}`));
    });
  });

  return { proc, wsUrl };
}

function buildHostMockScript(mocksJson) {
  return `<script>
(() => {
  const params = new URLSearchParams(location.search);
  const lang = params.get('lang') || 'en';
  const view = params.get('view') || 'routing';
  const mocks = ${mocksJson};
  const mock = mocks[lang] || mocks.en;

  try { localStorage.setItem('model_scheduler_lang', lang); } catch {}

  const origPost = window.postMessage.bind(window);
  const respond = (payload) => {
    setTimeout(() => {
      window.dispatchEvent(new MessageEvent('message', { data: payload, origin: location.origin, source: window }));
    }, 0);
  };

  const handleRpc = (msg) => {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.method === 'ui/initialize') {
      respond({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2026-01-26',
          hostInfo: { name: 'screenshot-harness', version: '1.0.0' },
          hostCapabilities: { openLinks: {}, serverTools: {} },
          hostContext: { theme: 'dark', locale: lang === 'zh' ? 'zh-CN' : 'en-US' },
        },
      });
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      let data = {};
      if (name === 'app_get_state') data = mock.state;
      else if (name === 'app_colab_overview') data = { ...mock.colabOverview, colabQuota: mock.state.colabQuota };
      else if (name === 'app_colab_drive_status') data = { ok: true, email: 'drive-user@example.com', hasDriveScope: true, gcloudInstalled: true };
      else if (name === 'app_colab_quota' || name === 'app_refresh_colab_quota') data = { colabQuota: mock.state.colabQuota };
      else if (name === 'app_refresh_agy_quota') data = { agyQuota: mock.state.agyQuota };
      else if (name === 'app_refresh_opencode_quota') data = { opencodeQuota: mock.state.opencodeQuota };
      else if (name === 'app_refresh_provider_quotas') data = { providerQuotas: mock.state.providerQuotas };
      else if (name === 'app_get_runs') data = { activeRun: null, activeRuns: [], runs: [], cooldowns: {} };
      else if (name === 'app_cli_detect') data = { clis: mock.state.clis };
      else if (name === 'app_get_quotas') data = { agyQuota: mock.state.agyQuota, opencodeQuota: mock.state.opencodeQuota, colabQuota: mock.state.colabQuota, providerQuotas: mock.state.providerQuotas };
      respond({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        },
      });
      return;
    }
    if (msg.id !== undefined) {
      respond({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  };

  // Intercept messages sent from the app to window.parent (same-window in standalone harness).
  window.addEventListener('message', (ev) => {
    if (ev.data && ev.data.jsonrpc === '2.0' && ev.data.method) {
      handleRpc(ev.data);
    }
  });
  window.__SCREENSHOT_VIEW__ = view;
  window.postMessage = origPost;
})();
</script>`;
}

async function capturePage(cdp, url, view, outPath, width = 1180) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, 650));

  if (view === 'colab' || view === 'colab-presets') {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        document.querySelector('[data-tab="colab"]')?.click();
      })()`,
    });
    await new Promise((r) => setTimeout(r, 450));
    if (view === 'colab-presets') {
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          document.querySelector('[data-colab-subtab="presets"]')?.click();
          setTimeout(() => {
            document.querySelector('[data-colab-preset-edit="preset-h3-vid-master"]')?.click();
          }, 80);
        })()`,
      });
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  const evalRes = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      document.documentElement.dataset.pinnedScroll = 'false';
      const shell = document.querySelector('.shell');
      const h = shell ? shell.scrollHeight : document.body.scrollHeight;
      return Math.ceil(Math.max(h + 20, 700));
    })()`,
    returnByValue: true,
  });
  const height = Number(evalRes?.result?.value || 1000);

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await new Promise((r) => setTimeout(r, 180));

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  await writeFile(outPath, buf);
  return { width: width * 2, height: height * 2, bytes: buf.byteLength };
}

async function main() {
  if (!existsSync(appHtmlPath)) {
    throw new Error('dist/plugin/ui/app.html not found. Run `npm run build` first.');
  }
  const chromeBin = findChromeBinary();
  await mkdir(outDir, { recursive: true });
  const pkg = JSON.parse(await readFile(join(rootDir, 'package.json'), 'utf8'));
  const rawHtml = await readFile(appHtmlPath, 'utf8');

  const mocksJson = JSON.stringify({
    en: buildMockPayload('en', pkg.version),
    zh: buildMockPayload('zh', pkg.version),
  }).replace(/<\//gu, '<\\/');

  // Strip any CSP meta only inside the ephemeral screenshot server HTML (never modifies dist/plugin).
  const html = rawHtml
    .replace(/<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/giu, '')
    .replace('<head>', `<head>${buildHostMockScript(mocksJson)}<style>html[data-pinned-scroll="false"],html[data-pinned-scroll="false"] body{height:auto!important;overflow:visible!important}</style>`);

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  const tempDir = await mkdtemp(join(tmpdir(), 'ms-agy-shots-'));
  let proc = null;
  let browserCdp = null;
  let pageCdp = null;

  try {
    const launched = await launchChrome(chromeBin, tempDir);
    proc = launched.proc;
    browserCdp = new CdpClient(launched.wsUrl);
    const created = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
    const listRes = await fetch(`http://127.0.0.1:${new URL(launched.wsUrl).port}/json/list`);
    const targets = await listRes.json();
    const pageTarget = targets.find((t) => t.id === created.targetId);
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('Failed to attach to Chrome page target');

    pageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');

    const jobs = [
      ['console-routing-en.png', 'routing', `${baseUrl}?view=routing&lang=en`],
      ['console-routing-zh.png', 'routing', `${baseUrl}?view=routing&lang=zh`],
      ['console-colab-en.png', 'colab', `${baseUrl}?view=colab&lang=en`],
      ['console-colab-zh.png', 'colab', `${baseUrl}?view=colab&lang=zh`],
      ['console-colab-presets-en.png', 'colab-presets', `${baseUrl}?view=colab-presets&lang=en`],
      ['console-colab-presets-zh.png', 'colab-presets', `${baseUrl}?view=colab-presets&lang=zh`],
    ];

    for (const [file, view, url] of jobs) {
      const info = await capturePage(pageCdp, url, view, join(outDir, file));
      console.log(`Captured ${file}: ${info.width}x${info.height} (${(info.bytes / 1024).toFixed(1)} KiB)`);
    }

    // Also capture DeepSeek Harness (DSH) routing screenshots from dist/dsh/lib/client.js if built.
    const dshClientPath = join(rootDir, 'dist', 'dsh', 'lib', 'client.js');
    if (existsSync(dshClientPath)) {
      const dshClientJs = await readFile(dshClientPath, 'utf8');
      const dshPkg = JSON.parse(await readFile(join(rootDir, 'dist', 'dsh', 'package.json'), 'utf8'));
      const buildDshMock = (lang) => {
        const base = buildMockPayload(lang, dshPkg.version);
        const nowIso = new Date().toISOString();
        const isZh = lang === 'zh';
        base.state.hostProfile = 'desktop';
        base.state.config.providers = {
          dsh: { id: 'dsh', name: 'DeepSeek Harness', builtin: true, kind: 'subscription', cli: 'dsh', enabled: true, defaultModel: '' },
          agy: { id: 'agy', name: 'Antigravity', kind: 'subscription', cli: 'agy', enabled: true, defaultModel: '' },
          opencode: { id: 'opencode', name: 'OpenCode Go', kind: 'subscription', cli: 'opencode', enabled: true, defaultModel: '' },
          openai: { id: 'openai', name: 'OpenAI', kind: 'payg', cli: 'codex', enabled: true, wireApi: 'responses', defaultModel: '' },
          deepseek: { id: 'deepseek', name: 'DeepSeek', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'chat', defaultModel: '' },
          kimi: { id: 'kimi', name: 'Kimi Coding', kind: 'payg', cli: 'auto', enabled: true, wireApi: 'anthropic', defaultModel: '' },
        };
        base.state.config.routing = {
          workflowEnabled: true,
          planMode: 'ensemble',
          implementMode: 'serial',
          maxParallel: 2,
          planConcurrency: 2,
          implementConcurrency: 2,
          plan: [
            { id: 'p1', providerId: 'dsh', model: 'deepseek-reasoner', label: 'DeepSeek Harness', enabled: true, effort: 'high' },
            { id: 'p2', providerId: 'openai', model: 'gpt-5.4', label: 'GPT-5.4 Planner', enabled: true, effort: 'high' },
            { id: 'p3', providerId: 'agy', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon', enabled: true, effort: '' },
          ],
          implement: [
            { id: 'i1', providerId: 'dsh', model: 'deepseek-chat', label: 'DeepSeek Harness', enabled: true, effort: 'medium' },
            { id: 'i2', providerId: 'openai', model: 'gpt-5.4', label: 'Codex Implementer', enabled: true, effort: 'medium' },
            { id: 'i3', providerId: 'opencode', model: 'glm-5', label: 'OpenCode GLM-5', enabled: true, effort: 'medium' },
          ],
          direct: [
            { id: 'd1', providerId: 'dsh', model: 'deepseek-chat', label: 'DeepSeek Harness', enabled: true, effort: '' },
          ],
        };
        base.state.dshQuota = {
          ok: true,
          fetchedAt: nowIso,
          authMode: 'account',
          profile: { id: 'demo-user', name: isZh ? '示例账号' : 'Demo User', contact: 'demo@example.com' },
          wallets: [
            { currency: 'CNY', total: 128.5, toppedUp: 100.0, granted: 28.5 },
            { currency: 'USD', total: 12.4, toppedUp: 12.4, granted: 0 },
          ],
        };
        return base;
      };
      const dshMocksJson = JSON.stringify({
        en: buildDshMock('en'),
        zh: buildDshMock('zh'),
      }).replace(/<\//gu, '<\\/');

      const dshHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="dark" />
<style>
  :root {
    --dsw-alias-bg-base: #111318;
    --dsw-alias-bg-layer-1: #16181f;
    --dsw-alias-bg-layer-2: #1c2029;
    --dsw-alias-bg-layer-3: #252a36;
    --dsw-alias-border-l1: rgba(255,255,255,0.09);
    --dsw-alias-border-l2: rgba(255,255,255,0.16);
    --dsw-alias-label-primary: #eef1f6;
    --dsw-alias-label-secondary: #a1aabc;
    --dsw-alias-label-tertiary: #737e93;
    --dsw-alias-label-on-color: #ffffff;
    --dsw-alias-state-business-primary: #3b7bff;
    --dsw-focus-ring-color: #60a5fa;
    --dsw-alias-state-success-primary: #22c55e;
    --dsw-alias-state-warn-primary: #f59e0b;
    --dsw-alias-state-error-primary: #ef4444;
    --dsw-alias-toast-bg: #eef1f6;
    --dsw-alias-toast-label: #16181f;
    --dsw-elevation-prominent: 0 8px 24px rgba(0,0,0,0.45);
    --dsw-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", system-ui, sans-serif;
    --ds-font-family-code: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  html, body { margin: 0; padding: 0; background: #0f1115; color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; height: auto !important; overflow: visible !important; }
  #mount-main { width: 100%; }
</style>
</head>
<body>
<div id="mount-main"></div>
<script>
(() => {
  const params = new URLSearchParams(location.search);
  const lang = params.get('lang') || 'en';
  const mocks = ${dshMocksJson};
  const mock = mocks[lang] || mocks.en;
  let loadedEntry = null;
  window.__ModuleLoader__ = { load(entry) { loadedEntry = entry; } };
  window.__bootDshShot = () => {
    const meta = loadedEntry.meta();
    const styleEl = document.createElement('style');
    styleEl.textContent = meta.stylesheets['console.css'].text();
    document.head.appendChild(styleEl);
    const el = document.createElement('div');
    document.getElementById('mount-main').appendChild(el);
    const slots = [];
    const effects = [];
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useRef: () => ({ current: el }),
      useEffect: (fn) => { effects.push(fn); },
    };
    const mod = loadedEntry.factory((id) => {
      if (id === 'react') return fakeReact;
      throw new Error('Unexpected require: ' + id);
    });
    const ctx = {
      locale: { register: () => () => {}, bind: () => (k) => k, getLocale: () => (lang === 'zh' ? 'zh-CN' : 'en-US') },
      on: () => () => {},
      slots: { inject: (_n, fn) => fn(), register: (spec, comp) => { slots.push({ ...spec, comp }); return () => {}; } },
      get: (k) => (k === 'sidebarRightTabs' ? { register: () => () => {} } : undefined),
      effect: (fn) => fn(),
      connection: {
        rpc: {
          async call(_ch, ep) {
            let val = {};
            if (ep === 'app_get_state') val = mock.state;
            else if (ep === 'app_refresh_dsh_quota') val = { dshQuota: mock.state.dshQuota };
            else if (ep === 'app_refresh_agy_quota') val = { agyQuota: mock.state.agyQuota };
            else if (ep === 'app_refresh_opencode_quota') val = { opencodeQuota: mock.state.opencodeQuota };
            else if (ep === 'app_refresh_colab_quota') val = { colabQuota: mock.state.colabQuota };
            else if (ep === 'app_refresh_provider_quotas') val = { providerQuotas: mock.state.providerQuotas };
            else if (ep === 'app_get_runs') val = { activeRun: null, activeRuns: [], runs: [], cooldowns: {} };
            else if (ep === 'app_cli_detect') val = { clis: mock.state.clis };
            return { ok: true, value: val };
          },
        },
      },
    };
    mod.apply(ctx);
    const mainSlot = slots.find((s) => s.name === 'main' && s.key === 'model-scheduler');
    mainSlot.comp({});
    for (const eff of effects) eff();
  };
})();
</script>
<script src="/dsh-client.js"></script>
<script>window.__bootDshShot();</script>
</body>
</html>`;

      const dshServer = http.createServer((req, res) => {
        if (req.url === '/dsh-client.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
          res.end(dshClientJs);
        } else {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(dshHtml);
        }
      });
      await new Promise((r) => dshServer.listen(0, '127.0.0.1', r));
      try {
        const dshBase = `http://127.0.0.1:${dshServer.address().port}/`;
        for (const [file, url] of [
          ['console-dsh-routing-en.png', `${dshBase}?lang=en`],
          ['console-dsh-routing-zh.png', `${dshBase}?lang=zh`],
        ]) {
          const info = await capturePage(pageCdp, url, 'routing', join(outDir, file));
          console.log(`Captured ${file}: ${info.width}x${info.height} (${(info.bytes / 1024).toFixed(1)} KiB)`);
        }
      } finally {
        dshServer.close();
      }
    }

    if (pageCdp.exceptions.length > 0) {
      throw new Error(`Runtime exceptions detected:\n${pageCdp.exceptions.join('\n')}`);
    }
    console.log('Screenshot generation completed (errors: []).');
  } finally {
    pageCdp?.close();
    browserCdp?.close();
    proc?.kill('SIGKILL');
    server.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
