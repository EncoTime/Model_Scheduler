/**
 * Dev-only automated 2× Retina screenshot generator for Model_Scheduler GitHub READMEs
 * and bilingual Feature & Configuration Guides (`docs/GUIDE.md`, `docs/GUIDE.zh-CN.md`).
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
import {
  appendTokenUsageEvent,
  createEmptyTokenStats,
  queryTokenStats,
} from '../packages/core/src/token-stats.mjs';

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
  ...(process.platform === 'win32'
    ? [
        process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        process.env.ProgramFiles && join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        process.env['ProgramFiles(x86)'] && join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : []),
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

function buildScenarioPresetsMock(lang) {
  const isZh = lang === 'zh';
  return [
    {
      id: 'debug-bugfix',
      name: isZh ? 'Debug 排障' : 'Debug & Bugfix',
      enabled: true,
      matchMode: 'keyword_or_intent',
      keywords: isZh ? ['debug', '排查报错', '修复bug'] : ['debug', 'bugfix', 'root cause'],
      whenToUse: isZh
        ? '定位并修复报错、崩溃、回归缺陷或偶现问题'
        : 'Diagnose and fix crashes, regressions, or failing tests',
      routingOverride: {
        planMode: 'inherit',
        implementMode: 'serial',
        preferredPlanModels: [],
        preferredImplementModels: [],
        mismatchPolicy: 'fallback_to_global',
      },
      stagePrompts: {
        overall: {
          enabled: true,
          text: isZh
            ? '- 先整理复现步骤、完整报错信息与相关日志，再交给细节规划。\n- 涉及第三方依赖问题时，先核对官方文档说明。'
            : '- Collect exact reproduction steps, error stack, and logs before planning.\n- Verify library behavior against official docs when relevant.',
        },
        plan: {
          enabled: true,
          text: isZh
            ? '- 按优先级列出根因假设、验证方法、最小改动位置与回归风险。'
            : '- List root-cause hypotheses, verification steps, minimal fix sites, and regression risks.',
        },
        implement: {
          enabled: true,
          text: isZh
            ? '- 先确认问题边界，再做最小改动修复并运行针对性测试，汇报实测结果。'
            : '- Confirm scope, apply the minimal fix, run targeted tests, and report exact outputs.',
        },
      },
      compatibility: {
        requiresPlanFileTools: true,
        authoredModels: ['gemini-4-carbon', 'gpt-5.4', 'deepseek-chat'],
      },
    },
    {
      id: 'game-feature-dev',
      name: isZh ? '游戏功能开发' : 'Game Feature Dev',
      enabled: true,
      matchMode: 'keyword_or_intent',
      keywords: isZh ? ['游戏开发', '玩法设计', '游戏功能'] : ['game dev', 'gameplay', 'game feature'],
      whenToUse: isZh
        ? '开发游戏玩法、战斗数值、关卡交互或渲染体验功能'
        : 'Build gameplay systems, physics, controls, UI feedback, or rendering features',
      routingOverride: {
        planMode: 'ensemble',
        implementMode: 'inherit',
        preferredPlanModels: [{ providerId: 'agy', model: 'gemini-4-carbon' }],
        preferredImplementModels: [],
        mismatchPolicy: 'fallback_to_global',
      },
      stagePrompts: {
        overall: {
          enabled: true,
          text: isZh
            ? '- 先明确核心玩法循环、性能预算、帧率目标及引擎版本约束。'
            : '- Clarify core loop, frame-rate/performance budget, and engine version constraints.',
        },
        plan: {
          enabled: true,
          text: isZh
            ? '- 拆解状态机、数据结构、输入响应、资源释放与边界碰撞情况。'
            : '- Break down state flow, data structures, input latency, cleanup, and edge collisions.',
        },
        implement: {
          enabled: true,
          text: isZh
            ? '- 避免在高频刷新循环里频繁分配临时对象，完成后补充关键逻辑校验。'
            : '- Avoid unnecessary allocations inside hot update loops and verify key gameplay checks.',
        },
      },
      compatibility: {
        requiresPlanFileTools: true,
        authoredModels: ['gemini-4-carbon', 'gpt-5.4', 'deepseek-chat'],
      },
    },
    {
      id: 'plugin-ext-dev',
      name: isZh ? '插件功能开发' : 'Plugin & Extension Dev',
      enabled: true,
      matchMode: 'keyword_only',
      keywords: isZh ? ['插件开发', '扩展功能', '开发插件'] : ['plugin dev', 'build extension', 'plugin feature'],
      whenToUse: isZh
        ? '开发或维护跨平台插件、工具栏扩展、配置导入导出与多语言界面'
        : 'Build or maintain plugins, UI panels, import/export flows, and localization',
      routingOverride: {
        planMode: 'inherit',
        implementMode: 'inherit',
        preferredPlanModels: [],
        preferredImplementModels: [],
        mismatchPolicy: 'fallback_to_global',
      },
      stagePrompts: {
        overall: {
          enabled: true,
          text: isZh
            ? '- 先核对对应平台的官方扩展规范与权限边界，确保兼容性和安全性。'
            : '- Check official extension guidelines and permission boundaries first.',
        },
        plan: {
          enabled: true,
          text: isZh
            ? '- 逐项列明配置兼容、多语言文案、空态/错误态与边界校验。'
            : '- Cover config compatibility, translations, empty/error states, and edge checks.',
        },
        implement: {
          enabled: true,
          text: isZh
            ? '- 同步更新相关测试与多语言词典，确认打包校验通过。'
            : '- Update related tests and translations, and verify packaging checks pass.',
        },
      },
      compatibility: {
        requiresPlanFileTools: true,
        authoredModels: ['gemini-4-carbon', 'gpt-5.4', 'deepseek-chat'],
      },
    },
  ];
}

function buildTokenStatsMock(lang) {
  const isZh = lang === 'zh';
  const nowMs = Date.now();
  const store = createEmptyTokenStats();
  const hour = 60 * 60 * 1000;
  const min = 60 * 1000;

  const sampleEvents = [
    // Previous 24h baseline (so delta badge renders realistically)
    { ts: nowMs - 30 * hour, cid: 'conv-prev-01', title: isZh ? '重构路由队列校验' : 'Refactor routing queue checks', stage: 'plan', mode: 'ensemble', pid: 'agy', model: 'gemini-4-carbon', in: 22400, out: 6200, cr: 8400, rt: 1800, dur: 11200, att: 1 },
    { ts: nowMs - 29 * hour, cid: 'conv-prev-01', title: isZh ? '重构路由队列校验' : 'Refactor routing queue checks', stage: 'implement', mode: 'serial', pid: 'openai', model: 'gpt-5.4', in: 38600, out: 14800, cr: 14200, rt: 0, dur: 24800, att: 1 },
    { ts: nowMs - 26 * hour, cid: 'conv-prev-02', title: isZh ? '修复配置导入边界测试' : 'Fix backup import boundary tests', stage: 'implement', mode: 'serial', pid: 'deepseek', model: 'deepseek-chat', in: 19200, out: 7100, cr: 5200, rt: 0, dur: 14500, att: 2 },
    // Current 24h window — realistic distribution across hours & sessions
    { ts: nowMs - 19 * hour, cid: 'conv-8f31a2', title: isZh ? '实现 Token 统计页签与数学聚合引擎' : 'Build Token Stats tab & aggregation engine', stage: 'plan', mode: 'ensemble', pid: 'agy', model: 'gemini-4-carbon', in: 28400, out: 7900, cr: 11200, rt: 2400, dur: 13800, att: 1 },
    { ts: nowMs - 18 * hour - 40 * min, cid: 'conv-8f31a2', title: isZh ? '实现 Token 统计页签与数学聚合引擎' : 'Build Token Stats tab & aggregation engine', stage: 'implement', mode: 'serial', pid: 'openai', model: 'gpt-5.4', in: 54200, out: 19600, cr: 21500, rt: 0, dur: 31400, att: 1 },
    { ts: nowMs - 14 * hour, cid: 'conv-4b92c7', title: isZh ? '排查流式响应断连与重试冷却' : 'Diagnose streaming disconnect & retry cooldown', stage: 'plan', mode: 'race', pid: 'deepseek', model: 'deepseek-reasoner', in: 18600, out: 6400, cr: 6800, rt: 3900, dur: 15200, att: 1 },
    { ts: nowMs - 13 * hour - 25 * min, cid: 'conv-4b92c7', title: isZh ? '排查流式响应断连与重试冷却' : 'Diagnose streaming disconnect & retry cooldown', stage: 'implement', mode: 'serial', pid: 'opencode', model: 'glm-5', in: 31800, out: 11400, cr: 9600, rt: 0, dur: 22100, att: 2 },
    { ts: nowMs - 9 * hour, cid: 'conv-7d10e5', title: isZh ? '优化多语言字典与辅助无障碍属性' : 'Polish i18n dictionaries & a11y attributes', stage: 'plan', mode: 'serial', pid: 'openai', model: 'gpt-5.4', in: 15400, out: 4800, cr: 4200, rt: 0, dur: 9400, att: 1 },
    { ts: nowMs - 8 * hour - 20 * min, cid: 'conv-7d10e5', title: isZh ? '优化多语言字典与辅助无障碍属性' : 'Polish i18n dictionaries & a11y attributes', stage: 'implement', mode: 'parallel', pid: 'deepseek', model: 'deepseek-chat', in: 27900, out: 10800, cr: 8100, rt: 0, dur: 18600, att: 1 },
    { ts: nowMs - 4 * hour - 15 * min, cid: 'conv-8f31a2', title: isZh ? '补充六端合规红线静态与沙盒测试' : 'Add 6-platform compliance boundary & sandbox tests', stage: 'plan', mode: 'ensemble', pid: 'agy', model: 'gemini-4-carbon', in: 24100, out: 6800, cr: 9400, rt: 2100, dur: 12100, att: 1 },
    { ts: nowMs - 3 * hour - 30 * min, cid: 'conv-8f31a2', title: isZh ? '补充六端合规红线静态与沙盒测试' : 'Add 6-platform compliance boundary & sandbox tests', stage: 'implement', mode: 'serial', pid: 'openai', model: 'gpt-5.4', in: 46800, out: 17200, cr: 18900, rt: 0, dur: 27600, att: 2 },
    { ts: nowMs - 1 * hour - 10 * min, cid: 'conv-8f31a2', title: isZh ? '验证多分辨率时间桶与区间清理预览' : 'Verify multi-resolution buckets & range cleanup preview', stage: 'implement', mode: 'serial', pid: 'deepseek', model: 'deepseek-reasoner', in: 21500, out: 8900, cr: 7200, rt: 4200, dur: 16400, att: 1 },
    { ts: nowMs - 18 * min, cid: 'conv-2e64b9', title: isZh ? '更新双语指引与自动化截图' : 'Update bilingual guide & automated screenshots', stage: 'plan', mode: 'serial', pid: 'opencode', model: 'glm-5', in: 12800, out: 3900, cr: 3100, rt: 0, dur: 8200, att: 1 },
  ];

  sampleEvents.forEach((item, idx) => {
    appendTokenUsageEvent(store, {
      id: `evt-demo-${idx + 1}`,
      ts: item.ts,
      cid: item.cid,
      title: item.title,
      src: 'workflow',
      stage: item.stage,
      mode: item.mode,
      pid: item.pid,
      model: item.model,
      st: 'succeeded',
      dur: item.dur,
      in: item.in,
      out: item.out,
      cr: item.cr,
      rt: item.rt,
      att: item.att,
      hu: true,
    });
  });

  return queryTokenStats(store, { range: '1d', source: 'workflow', sortBy: 'tokens', nowMs });
}

function buildMockPayload(lang, version) {
  const isZh = lang === 'zh';
  const nowIso = new Date().toISOString();
  const sampleModels = [
    'gpt-5.4',
    'gpt-5.4-mini',
    'gpt-5.3-codex',
    'deepseek-chat',
    'deepseek-reasoner',
    'glm-5',
    'glm-5-turbo',
    'minimax-m2.5',
    'minimax-m2.5-highspeed',
    'kimi-k2.5',
    'qwen3-coder-plus',
    'gemini-4-carbon',
  ];
  const scenarioPresets = buildScenarioPresetsMock(lang);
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
          openai: {
            id: 'openai',
            name: 'OpenAI',
            kind: 'payg',
            cli: 'codex',
            enabled: true,
            wireApi: 'responses',
            defaultBaseUrl: 'https://api.openai.com/v1',
            baseUrl: 'https://api.openai.com/v1',
            defaultModel: 'gpt-5.4',
            timeoutSec: 300,
            planSandbox: 'read-only',
            implementSandbox: 'workspace-write',
            rotationMode: 'ordered',
            fetchedModels: sampleModels,
            selectedModels: sampleModels.slice(0, 9),
            modelsFetchedAt: nowIso,
          },
          deepseek: {
            id: 'deepseek',
            name: 'DeepSeek',
            kind: 'payg',
            cli: 'auto',
            enabled: true,
            wireApi: 'chat',
            defaultBaseUrl: 'https://api.deepseek.com/v1',
            baseUrl: 'https://api.deepseek.com/v1',
            defaultModel: 'deepseek-chat',
            timeoutSec: 300,
            planSandbox: 'read-only',
            implementSandbox: 'workspace-write',
            rotationMode: 'ordered',
            fetchedModels: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3.2', 'deepseek-v3.2-exp', 'deepseek-r1', 'deepseek-coder'],
            selectedModels: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3.2', 'deepseek-r1'],
            modelsFetchedAt: nowIso,
          },
          kimi: {
            id: 'kimi',
            name: 'Kimi Coding',
            kind: 'payg',
            cli: 'auto',
            enabled: true,
            wireApi: 'anthropic',
            defaultBaseUrl: 'https://api.moonshot.cn/anthropic',
            baseUrl: 'https://api.moonshot.cn/anthropic',
            defaultModel: 'kimi-k2.5',
            timeoutSec: 300,
            planSandbox: 'read-only',
            implementSandbox: 'workspace-write',
            rotationMode: 'ordered',
            fetchedModels: ['kimi-k2.5'],
            selectedModels: ['kimi-k2.5'],
            modelsFetchedAt: nowIso,
          },
        },
        routing: {
          planMode: 'ensemble',
          implementMode: 'serial',
          maxParallel: 2,
          planConcurrency: 2,
          implementConcurrency: 2,
          hiddenClis: ['pi'],
          scenarioPresets,
          stagePrompts: {
            overall: { enabled: false, text: '' },
            plan: { enabled: false, text: '' },
            implement: { enabled: false, text: '' },
          },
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
          agyUsageCacheSec: 120,
          rateLimitCooldownSec: 60,
          networkCooldownSec: 30,
          maxProviderSwitches: 5,
          maxKeyRetriesPerProvider: 3,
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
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
                  fallbackPolicy: { mode: 'any', maxAttempts: 2, maxDurationSec: 60, retryIntervalSec: 15 },
                  taskPrompt: 'Use for flagship high-resolution final video renders and automatically save outputs to Google Drive.',
                },
              ],
        },
        cliPaths: {},
        preferHomebrew: true,
        logging: { enabled: true, level: 'info', retentionHours: 72 },
        triggerMode: 'keywords',
        orchestratorYield: { keywords: true, global: true },
        triggers: [
          { id: 'builtin-default', phrase: 'Model Scheduler', enabled: true, builtin: true },
          { id: 'trg-demo-1', phrase: isZh ? '使用ms' : 'use ms', enabled: true, builtin: false },
        ],
      },
      keys: {
        openai: [{ id: 'k-oai-1', label: 'Primary', masked: 'sk-***demo', enabled: true, status: 'healthy', successCount: 28, failCount: 0, lastLatencyMs: 412 }],
        deepseek: [
          { id: 'k-ds-1', label: isZh ? '主力密钥' : 'Primary Key', masked: 'sk-***demo1', enabled: true, status: 'healthy', successCount: 41, failCount: 0, lastLatencyMs: 285 },
          { id: 'k-ds-2', label: isZh ? '备用密钥' : 'Backup Key', masked: 'sk-***demo2', enabled: true, status: 'healthy', successCount: 12, failCount: 0, lastLatencyMs: 310 },
        ],
        kimi: [{ id: 'k-km-1', label: 'Primary', masked: 'sk-***demo', enabled: true, status: 'healthy', successCount: 16, failCount: 0, lastLatencyMs: 360 }],
        opencode: [{ id: 'k-oc-1', label: 'Go Key', masked: 'oc-***demo', enabled: true, status: 'healthy', successCount: 19, failCount: 0, lastLatencyMs: 340 }],
      },
      balanceAuth: {},
      clis: {
        agy: { id: 'agy', name: 'Antigravity CLI', installed: true, inPath: true, canAutoInstall: false, version: '1.6.5', displayPath: 'agy (v1.6.5)', checkedAt: nowIso },
        codex: { id: 'codex', name: 'Codex CLI', installed: true, inPath: true, canAutoInstall: true, version: '0.42.0', latestVersion: '0.43.0', updateAvailable: true, upgradable: true, displayPath: 'codex (v0.42.0)', checkedAt: nowIso },
        claude: { id: 'claude', name: 'Claude Code CLI', installed: true, inPath: true, canAutoInstall: true, version: '1.2.0', displayPath: 'claude (v1.2.0)', checkedAt: nowIso },
        opencode: { id: 'opencode', name: 'OpenCode CLI', installed: true, inPath: true, canAutoInstall: true, version: '0.8.0', displayPath: 'opencode (v0.8.0)', checkedAt: nowIso },
        dsh: { id: 'dsh', name: 'DeepSeek Harness CLI', installed: true, inPath: true, canAutoInstall: true, version: '0.4.0-rc.1', displayPath: 'dsh (v0.4.0-rc.1)', checkedAt: nowIso },
        pi: { id: 'pi', name: 'Pi CLI', installed: true, inPath: true, canAutoInstall: true, version: '1.12.0', displayPath: 'pi (v1.12.0)', checkedAt: nowIso },
        colab: { id: 'colab', name: 'Google Colab CLI', installed: true, inPath: true, optional: true, canAutoInstall: true, version: '0.5.0', displayPath: 'colab (v0.5.0)', checkedAt: nowIso },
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
          summary: { currency: 'CNY', remaining: 133.5, used: 16.5, total: 150.0, remainingPercent: 89 },
          keys: {
            'k-ds-1': { ok: true, currency: 'CNY', remaining: 133.5 },
            'k-ds-2': { ok: true, currency: 'CNY', remaining: 68.0 },
          },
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
      runs: [
        {
          id: 'run-demo-02',
          conversationId: 'conv-demo-8f2a',
          sessionTitle: isZh ? '排查并修复登录超时重试 Bug' : 'Fix login timeout retry bug',
          taskTitle: isZh ? '按最小改动修复超时重试并补齐测试' : 'Apply minimal timeout retry fix with tests',
          workspaceName: 'demo-app',
          stage: 'implement',
          mode: 'serial',
          status: 'succeeded',
          pluginVersion: version,
          presetId: 'debug-bugfix',
          presetName: isZh ? 'Debug 排障' : 'Debug & Bugfix',
          startedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
          completedAt: new Date(Date.now() - 2 * 60_000 - 18_000).toISOString(),
          durationMs: 42_000,
          ttfbMs: 820,
          tokensPerSec: 64.5,
          finishReason: 'stop',
          winnerProviderId: 'openai',
          winnerModel: 'gpt-5.4',
          changedFiles: ['src/auth/retry.js', 'tests/retry.test.js'],
          usage: { input_tokens: 4820, output_tokens: 1640, cache_read_input_tokens: 2890, reasoning_tokens: 410 },
          attempts: [
            { providerId: 'deepseek', model: 'deepseek-chat', runner: 'http', keySlot: 1, httpStatus: 429, cooldownTriggeredSec: 30, outcome: 'failed', failureKind: 'rate_limited', durationMs: 1400, error: '429 Too Many Requests' },
            { providerId: 'openai', model: 'gpt-5.4', runner: 'codex', keySlot: 1, httpStatus: 200, ttfbMs: 820, tokensPerSec: 64.5, finishReason: 'stop', requestId: 'req_demo_02', outcome: 'succeeded', durationMs: 40_600 },
          ],
        },
        {
          id: 'run-demo-01',
          conversationId: 'conv-demo-8f2a',
          sessionTitle: isZh ? '排查并修复登录超时重试 Bug' : 'Fix login timeout retry bug',
          taskTitle: isZh ? '排查登录超时后重复提交的根因' : 'Diagnose duplicate submit on login timeout',
          workspaceName: 'demo-app',
          stage: 'plan',
          mode: 'ensemble',
          status: 'succeeded',
          pluginVersion: version,
          presetId: 'debug-bugfix',
          presetName: isZh ? 'Debug 排障' : 'Debug & Bugfix',
          startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          completedAt: new Date(Date.now() - 4 * 60_000 - 30_000).toISOString(),
          durationMs: 30_000,
          winnerProviderId: 'agy',
          winnerModel: 'gemini-4-carbon',
          usage: { input_tokens: 3250, output_tokens: 1180 },
          attempts: [
            { providerId: 'agy', model: 'gemini-4-carbon', runner: 'agy', outcome: 'succeeded', durationMs: 28_000 },
            { providerId: 'openai', model: 'gpt-5.4', runner: 'codex', outcome: 'succeeded', durationMs: 30_000 },
          ],
        },
      ],
      updaterStatus: {
        installChannel: { managed: false, mode: 'local', source: 'local' },
        lastCheck: { status: 'up_to_date', hasUpdate: false, latestVersion: version, currentVersion: version },
        job: { state: 'idle', restartRequired: false, targetVersion: null, log: '' },
        effectiveRepo: 'EncoTime/Model_Scheduler',
      },
      maxTriggerCount: 20,
      providerTemplates: [
        { id: 'openai', name: 'OpenAI', group: 'International', defaultBaseUrl: 'https://api.openai.com/v1', wireApi: 'responses' },
        { id: 'deepseek', name: 'DeepSeek', group: 'Domestic', defaultBaseUrl: 'https://api.deepseek.com/v1', wireApi: 'chat' },
        { id: 'kimi', name: 'Kimi Coding', group: 'Domestic', defaultBaseUrl: 'https://api.moonshot.cn/anthropic', wireApi: 'anthropic' },
      ],
      wireApiOptions: [
        { id: 'chat', label: 'Chat Completions' },
        { id: 'responses', label: 'Responses API' },
        { id: 'anthropic', label: 'Anthropic Messages' },
        { id: 'gemini', label: 'Gemini Native' },
      ],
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
    tokenStats: buildTokenStatsMock(lang),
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
      else if (name === 'app_get_runs') data = { activeRun: null, activeRuns: [], runs: mock.state.runs || [], cooldowns: {} };
      else if (name === 'app_get_token_stats') data = mock.tokenStats;
      else if (name === 'app_clear_token_stats') data = { ok: true, mode: 'last', preset: '1h', deletedEvents: 1, deletedBuckets: 1, remainingEvents: 12 };
      else if (name === 'app_cli_detect') data = { clis: mock.state.clis };
      else if (name === 'app_get_packy_catalog') data = mock.state.packyCatalog;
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

const SAMPLE_IMPORT_JSON = JSON.stringify(
  {
    format: 'model-scheduler-scenario-presets-v1',
    presets: [
      {
        id: 'debug-bugfix',
        name: 'Debug Fix',
        enabled: true,
        matchMode: 'keyword_or_intent',
        keywords: ['debug', 'bugfix'],
        whenToUse: 'Diagnose and fix crashes or regressions',
        routingOverride: { planMode: 'inherit', implementMode: 'inherit' },
      },
    ],
  },
  null,
  2,
);

async function applyViewSetup(cdp, view, lang) {
  const isZh = lang === 'zh';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(650);

  const runExpr = async (expression) => cdp.send('Runtime.evaluate', { expression });

  if (view === 'quotas' || view === 'quotas-annotated') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="quotas"]')?.click();
    })()`);
    await wait(300);
  } else if (view === 'routing' || view === 'routing-annotated' || view === 'scenario-presets' || view === 'scenario-import') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="routing"]')?.click();
    })()`);
    await wait(350);
    if (view === 'scenario-presets' || view === 'scenario-import') {
      await runExpr(`(() => {
        const d = document.querySelector('details[data-details-id="stage-prompts"]');
        if (d) d.open = true;
      })()`);
      await wait(120);
      if (view === 'scenario-import') {
        await runExpr(`(() => {
          document.querySelector('[data-id="btn-scenario-import-toggle"]')?.click();
        })()`);
        await wait(160);
        const sampleJsonLit = JSON.stringify(SAMPLE_IMPORT_JSON);
        await runExpr(`(() => {
          const ta = document.querySelector('[data-id="scenario-import-box"]');
          if (ta) {
            ta.value = ${sampleJsonLit};
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()`);
        await wait(100);
      }
    } else if (view === 'routing-annotated') {
      await runExpr(`(() => {
        const fp = document.querySelector('details[data-details-id="failover-params"]');
        if (fp) fp.open = true;
      })()`);
      await wait(120);
    }
  } else if (view === 'providers' || view === 'providers-annotated') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="providers"]')?.click();
    })()`);
    await wait(350);
    await runExpr(`(() => {
      const dsBtn = document.querySelector('[data-select-provider="deepseek"]');
      const oaiBtn = document.querySelector('[data-select-provider="openai"]');
      (dsBtn || oaiBtn)?.click();
    })()`);
    await wait(250);
  } else if (view === 'keys') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="keys"]')?.click();
    })()`);
    await wait(350);
    await runExpr(`(() => {
      document.querySelector('[data-select-key-pool="deepseek"]')?.click();
    })()`);
    await wait(220);
  } else if (view === 'clis') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="clis"]')?.click();
    })()`);
    await wait(350);
  } else if (view === 'colab' || view === 'colab-presets') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="colab"]')?.click();
    })()`);
    await wait(450);
    if (view === 'colab-presets') {
      await runExpr(`(() => {
        document.querySelector('[data-colab-subtab="presets"]')?.click();
        setTimeout(() => {
          document.querySelector('[data-colab-preset-edit="preset-h3-vid-master"]')?.click();
        }, 80);
      })()`);
      await wait(450);
    }
  } else if (view === 'triggers') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="triggers"]')?.click();
    })()`);
    await wait(350);
  } else if (view === 'stats' || view === 'stats-annotated') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="stats"]')?.click();
    })()`);
    await wait(450);
  } else if (view === 'runs') {
    await runExpr(`(() => {
      document.querySelector('[data-tab="runs"]')?.click();
    })()`);
    await wait(350);
    await runExpr(`(() => {
      const up = document.querySelector('details[data-details-id="updater-panel"]');
      if (up) up.open = true;
    })()`);
    await wait(150);
  }

  void isZh;
}

async function injectAnnotationsSvg(cdp, annotations = [], width = 1180) {
  if (!Array.isArray(annotations) || annotations.length === 0) return;
  const specJson = JSON.stringify(annotations);
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      document.getElementById('__ms-doc-annotations')?.remove();
      const specs = ${specJson};
      const missing = [];
      const docW = Math.max(document.documentElement.scrollWidth, ${width});
      const shell = document.querySelector('.shell');
      const docH = Math.ceil(Math.max((shell ? shell.scrollHeight : document.body.scrollHeight) + 20, 700));
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.id = '__ms-doc-annotations';
      svg.setAttribute('xmlns', NS);
      svg.setAttribute('width', String(docW));
      svg.setAttribute('height', String(docH));
      svg.setAttribute('viewBox', '0 0 ' + docW + ' ' + docH);
      svg.style.cssText = 'position:absolute;top:0;left:0;width:' + docW + 'px;height:' + docH + 'px;pointer-events:none;z-index:99999;overflow:visible;';

      const defs = document.createElementNS(NS, 'defs');
      const mk = document.createElementNS(NS, 'marker');
      mk.setAttribute('id', 'ms-arrow-red');
      mk.setAttribute('viewBox', '0 0 10 10');
      mk.setAttribute('refX', '8');
      mk.setAttribute('refY', '5');
      mk.setAttribute('markerWidth', '7');
      mk.setAttribute('markerHeight', '7');
      mk.setAttribute('orient', 'auto-start-reverse');
      const mkPath = document.createElementNS(NS, 'path');
      mkPath.setAttribute('d', 'M 0 1 L 10 5 L 0 9 z');
      mkPath.setAttribute('fill', '#ff3b30');
      mk.appendChild(mkPath);
      defs.appendChild(mk);
      svg.appendChild(defs);

      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const el = (tag, attrs) => {
        const node = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        return node;
      };

      for (const spec of specs) {
        const target = document.querySelector(spec.selector);
        if (!target) {
          missing.push({ num: spec.num, selector: spec.selector });
          continue;
        }
        const r = target.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) {
          missing.push({ num: spec.num, selector: spec.selector + ' (zero rect)' });
          continue;
        }
        const pad = spec.pad ?? 5;
        const x = clamp(r.left + window.scrollX - pad, 4, docW - 8);
        const y = clamp(r.top + window.scrollY - pad, 4, docH - 8);
        const w = clamp(r.width + pad * 2, 12, docW - x - 4);
        const h = clamp(r.height + pad * 2, 12, docH - y - 4);

        // White outer halo + crisp red highlight box
        svg.appendChild(el('rect', { x, y, width: w, height: h, rx: 9, ry: 9, fill: 'none', stroke: '#ffffff', 'stroke-width': 6, opacity: 0.9 }));
        svg.appendChild(el('rect', { x, y, width: w, height: h, rx: 9, ry: 9, fill: 'rgba(255,59,48,0.06)', stroke: '#ff3b30', 'stroke-width': 3.2 }));

        const dist = spec.dist ?? 38;
        const side = spec.side || 'left';
        let bx = x - dist;
        let by = y + h / 2;
        let tx = x - 2;
        let ty = y + h / 2;
        if (side === 'right') {
          bx = x + w + dist;
          by = y + h / 2;
          tx = x + w + 2;
          ty = y + h / 2;
        } else if (side === 'top') {
          bx = x + w / 2 + (spec.dx || 0);
          by = y - dist;
          tx = x + w / 2 + (spec.dx || 0);
          ty = y - 2;
        } else if (side === 'bottom') {
          bx = x + w / 2 + (spec.dx || 0);
          by = y + h + dist;
          tx = x + w / 2 + (spec.dx || 0);
          ty = y + h + 2;
        }
        bx = clamp(bx + (side === 'left' || side === 'right' ? (spec.dx || 0) : 0), 20, docW - 20);
        by = clamp(by + (side === 'left' || side === 'right' ? (spec.dy || 0) : 0), 20, docH - 20);

        const len = Math.hypot(tx - bx, ty - by);
        const startOffset = len > 20 ? 15 : 0;
        const sx = len > 0 ? bx + ((tx - bx) / len) * startOffset : bx;
        const sy = len > 0 ? by + ((ty - by) / len) * startOffset : by;

        if (len > 18) {
          svg.appendChild(el('line', { x1: sx, y1: sy, x2: tx, y2: ty, stroke: '#ffffff', 'stroke-width': 5.5, 'stroke-linecap': 'round', opacity: 0.9 }));
          svg.appendChild(el('line', { x1: sx, y1: sy, x2: tx, y2: ty, stroke: '#ff3b30', 'stroke-width': 3, 'stroke-linecap': 'round', 'marker-end': 'url(#ms-arrow-red)' }));
        }

        svg.appendChild(el('circle', { cx: bx, cy: by, r: 14, fill: '#ff3b30', stroke: '#ffffff', 'stroke-width': 2.5 }));
        const num = el('text', {
          x: bx,
          y: by + 5,
          fill: '#ffffff',
          'font-size': '14',
          'font-weight': '700',
          'text-anchor': 'middle',
          'font-family': '-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif',
        });
        num.textContent = String(spec.num);
        svg.appendChild(num);
      }

      document.body.style.position = 'relative';
      document.body.appendChild(svg);
      return missing;
    })()`,
    returnByValue: true,
  });
  const missing = res?.result?.value || [];
  if (Array.isArray(missing) && missing.length > 0) {
    throw new Error(`Annotation selector(s) failed to match: ${JSON.stringify(missing)}`);
  }
}

async function capturePage(cdp, url, view, lang, outPath, { width = 1180, annotations = null } = {}) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url });
  await applyViewSetup(cdp, view, lang);

  const evalRes = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      document.documentElement.dataset.pinnedScroll = 'false';
      const shell = document.querySelector('.shell');
      const h = shell ? shell.scrollHeight : document.body.scrollHeight;
      return Math.ceil(Math.max(h + 24, 700));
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

  if (annotations) {
    await injectAnnotationsSvg(cdp, annotations, width);
    await new Promise((r) => setTimeout(r, 80));
  }

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(shot.data, 'base64');
  await writeFile(outPath, buf);
  return { width: width * 2, height: height * 2, bytes: buf.byteLength };
}

function buildAnnotationSpecs() {
  return {
    quotas: [
      { num: 1, selector: '.quota-card-drag-handle', side: 'top', dist: 34 },
      { num: 2, selector: '[data-id="btn-refresh-quota"]', side: 'left', dist: 32 },
      { num: 3, selector: '[data-info-tip-trigger$="tip-provider-quotas-layout"]', side: 'top', dist: 26 },
    ],
    routingOverview: [
      { num: 1, selector: '.topbar-actions', side: 'bottom', dist: 28 },
      { num: 2, selector: '.stage-mode-controls', side: 'top', dist: 28, dx: -16 },
      { num: 3, selector: '[data-stage-list="plan"] .drag-handle', side: 'left', dist: 32, dx: 0 },
      { num: 4, selector: 'details[data-details-id="stage-prompts"] > summary', side: 'top', dist: 28, dx: -80 },
      { num: 5, selector: 'details[data-details-id="failover-params"] > summary', side: 'top', dist: 28, dx: 60 },
    ],
    scenarioPresets: [
      { num: 1, selector: '[data-id="btn-scenario-copy-ai-template"]', side: 'top', dist: 26 },
      { num: 2, selector: '[data-id="btn-scenario-import-toggle"]', side: 'top', dist: 26 },
      { num: 3, selector: '[data-id="btn-scenario-add"]', side: 'top', dist: 26 },
      { num: 4, selector: '[data-scenario-calibrate="game-feature-dev"]', side: 'left', dist: 32 },
      { num: 5, selector: 'details[data-details-id="stage-prompts-default"] > summary', side: 'bottom', dist: 24, dx: -80 },
    ],
    scenarioImport: [
      { num: 1, selector: '[data-id="scenario-import-mode"]', side: 'top', dist: 26 },
      { num: 2, selector: '[data-id="scenario-import-box"]', side: 'top', dist: 26, dx: -120 },
      { num: 3, selector: '[data-id="btn-scenario-import-confirm"]', side: 'left', dist: 36 },
    ],
    providersModels: [
      { num: 1, selector: '[data-select-provider="deepseek"]', side: 'bottom', dist: 26 },
      { num: 2, selector: '[data-goto-key-pool="deepseek"]', side: 'right', dist: 34 },
      { num: 3, selector: '[data-id="btn-fetch-models"]', side: 'left', dist: 34 },
      { num: 4, selector: '.model-picker-footer', side: 'bottom', dist: 24, dx: -140 },
    ],
    keys: [
      { num: 1, selector: '[data-id="btn-add-key"]', side: 'top', dist: 28 },
      { num: 2, selector: 'details[data-details-id="bulk-import-deepseek"]', side: 'left', dist: 30 },
      { num: 3, selector: '[data-set-rotation="ordered"]', side: 'top', dist: 28 },
      { num: 4, selector: '[data-key-row-id="k-ds-2"] .slot-actions', side: 'bottom', dist: 26 },
    ],
    clis: [
      { num: 1, selector: '[data-id="btn-detect-all-clis"]', side: 'bottom', dist: 24 },
      { num: 2, selector: '[data-cli-install="codex"]', side: 'left', dist: 34 },
      { num: 3, selector: '[data-id="toggle-colab-monitor"]', side: 'bottom', dist: 24 },
      { num: 4, selector: '.cli-drag-handle', side: 'left', dist: 30 },
      { num: 5, selector: '.cli-hidden-tray-btn', side: 'top', dist: 24 },
    ],
    colabPresets: [
      { num: 1, selector: '.subtab-pills', side: 'bottom', dist: 24 },
      { num: 2, selector: '[data-id="btn-colab-preset-copy-ai-template"]', side: 'top', dist: 26 },
      { num: 3, selector: '[data-id="btn-colab-preset-import-toggle"]', side: 'top', dist: 26 },
      { num: 4, selector: '[data-id="colab-preset-auto-fallback"]', side: 'top', dist: 24 },
    ],
    triggers: [
      { num: 1, selector: '.trigger-mode-switch', side: 'bottom', dist: 24, dx: -80 },
      { num: 2, selector: '[data-id="toggle-yield-orchestrator"]', side: 'left', dist: 34 },
      { num: 3, selector: '[data-id="btn-add-trigger"]', side: 'top', dist: 28 },
    ],
    stats: [
      { num: 1, selector: '.stats-range-group', side: 'top', dist: 24, dx: -20 },
      { num: 2, selector: '[data-id="btn-stats-clear-toggle"]', side: 'top', dist: 24 },
      { num: 3, selector: '.stats-chart-card', side: 'top', dist: 24, dx: 60 },
      { num: 4, selector: '.stats-sessions-card', side: 'top', dist: 24, dx: -160 },
    ],
    runs: [
      { num: 1, selector: '.runs-task-list', side: 'right', dist: 30 },
      { num: 2, selector: '.trace-chain', side: 'right', dist: 30 },
      { num: 3, selector: '[data-id="btn-gen-diag"]', side: 'left', dist: 34 },
    ],
  };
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

    const ann = buildAnnotationSpecs();

    const jobs = [
      // Clean README screenshots
      ['console-quotas-en.png', 'quotas', 'en', null],
      ['console-quotas-zh.png', 'quotas', 'zh', null],
      ['console-routing-en.png', 'routing', 'en', null],
      ['console-routing-zh.png', 'routing', 'zh', null],
      ['console-scenario-presets-en.png', 'scenario-presets', 'en', null],
      ['console-scenario-presets-zh.png', 'scenario-presets', 'zh', null],
      ['console-providers-en.png', 'providers', 'en', null],
      ['console-providers-zh.png', 'providers', 'zh', null],
      ['console-stats-en.png', 'stats', 'en', null],
      ['console-stats-zh.png', 'stats', 'zh', null],
      ['console-colab-en.png', 'colab', 'en', null],
      ['console-colab-zh.png', 'colab', 'zh', null],
      ['console-colab-presets-en.png', 'colab-presets', 'en', null],
      ['console-colab-presets-zh.png', 'colab-presets', 'zh', null],
      // Annotated Guide screenshots (red callout boxes + arrows + numbered badges)
      ['guide-quotas-en.png', 'quotas-annotated', 'en', ann.quotas],
      ['guide-quotas-zh.png', 'quotas-annotated', 'zh', ann.quotas],
      ['guide-routing-overview-en.png', 'routing-annotated', 'en', ann.routingOverview],
      ['guide-routing-overview-zh.png', 'routing-annotated', 'zh', ann.routingOverview],
      ['guide-scenario-presets-en.png', 'scenario-presets', 'en', ann.scenarioPresets],
      ['guide-scenario-presets-zh.png', 'scenario-presets', 'zh', ann.scenarioPresets],
      ['guide-scenario-import-en.png', 'scenario-import', 'en', ann.scenarioImport],
      ['guide-scenario-import-zh.png', 'scenario-import', 'zh', ann.scenarioImport],
      ['guide-providers-models-en.png', 'providers-annotated', 'en', ann.providersModels],
      ['guide-providers-models-zh.png', 'providers-annotated', 'zh', ann.providersModels],
      ['guide-keys-en.png', 'keys', 'en', ann.keys],
      ['guide-keys-zh.png', 'keys', 'zh', ann.keys],
      ['guide-clis-en.png', 'clis', 'en', ann.clis],
      ['guide-clis-zh.png', 'clis', 'zh', ann.clis],
      ['guide-colab-presets-en.png', 'colab-presets', 'en', ann.colabPresets],
      ['guide-colab-presets-zh.png', 'colab-presets', 'zh', ann.colabPresets],
      ['guide-triggers-en.png', 'triggers', 'en', ann.triggers],
      ['guide-triggers-zh.png', 'triggers', 'zh', ann.triggers],
      ['guide-stats-en.png', 'stats-annotated', 'en', ann.stats],
      ['guide-stats-zh.png', 'stats-annotated', 'zh', ann.stats],
      ['guide-runs-backup-en.png', 'runs', 'en', ann.runs],
      ['guide-runs-backup-zh.png', 'runs', 'zh', ann.runs],
    ];

    const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length) || '';
    const onlyFilters = onlyArg ? onlyArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const matchesOnly = (file) => onlyFilters.length === 0 || onlyFilters.some((f) => file.includes(f));

    for (const [file, view, lang, annotations] of jobs) {
      if (!matchesOnly(file)) continue;
      const url = `${baseUrl}?view=${encodeURIComponent(view)}&lang=${lang}`;
      const info = await capturePage(pageCdp, url, view, lang, join(outDir, file), { annotations });
      console.log(`Captured ${file}: ${info.width}x${info.height} (${(info.bytes / 1024).toFixed(1)} KiB)`);
    }

    // Also capture DeepSeek Harness (DSH) routing screenshots from dist/dsh/lib/client.js if built.
    const dshClientPath = join(rootDir, 'dist', 'dsh', 'lib', 'client.js');
    if (existsSync(dshClientPath) && (matchesOnly('console-dsh-routing-en.png') || matchesOnly('console-dsh-routing-zh.png'))) {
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
          directModelEnabled: true,
          planMode: 'ensemble',
          implementMode: 'serial',
          maxParallel: 2,
          planConcurrency: 2,
          implementConcurrency: 2,
          scenarioPresets: buildScenarioPresetsMock(lang),
          stagePrompts: {
            overall: { enabled: false, text: '' },
            plan: { enabled: false, text: '' },
            implement: { enabled: false, text: '' },
          },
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
            else if (ep === 'app_get_runs') val = { activeRun: null, activeRuns: [], runs: mock.state.runs || [], cooldowns: {} };
            else if (ep === 'app_get_token_stats') val = mock.tokenStats;
            else if (ep === 'app_clear_token_stats') val = { ok: true, mode: 'last', preset: '1h', deletedEvents: 1, deletedBuckets: 1, remainingEvents: 12 };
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
        for (const [file, url, lang] of [
          ['console-dsh-routing-en.png', `${dshBase}?lang=en`, 'en'],
          ['console-dsh-routing-zh.png', `${dshBase}?lang=zh`, 'zh'],
        ]) {
          const info = await capturePage(pageCdp, url, 'routing', lang, join(outDir, file));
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
