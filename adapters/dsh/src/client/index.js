/**
 * DeepSeek Harness Web Client entry for `dsh-model-scheduler`.
 * Registers:
 *   - Left sidebar full-page console (`sidebar.panellist` + `main` keyed slot)
 *   - Session right sidebar companion tab (`sidebarRightTabs` + `sidebar.right.pane.tab`)
 *   - Plugins page quick action (`plugins.bundle.config` + `plugins.detail.actions`)
 *   - Optional tool call summary card (`tool.call.toolview` for run_detail_plan / run_code_implement)
 */

import React from 'react';
import * as dshI18n from './i18n.js';
import {
  DSH_PLATFORM_PROFILE,
  createDshExtensions,
  normalizeDshStatePayload,
} from './dsh-extensions.js';
import { mountConsole } from '#ui/controller.js';

export const PANEL_ID = 'model-scheduler';
export const TAB_ID = 'dsh-model-scheduler/console';
export const TAB_KIND = 'model-scheduler';
export const LOCALE_NS = 'modelScheduler';
export const RPC_CHANNEL = '/model-scheduler';

export const inject = ['slots', 'locale', 'connection'];

function SchedulerIcon() {
  return React.createElement(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    React.createElement('circle', { cx: 6, cy: 6, r: 2.5 }),
    React.createElement('circle', { cx: 18, cy: 6, r: 2.5 }),
    React.createElement('circle', { cx: 12, cy: 18, r: 2.5 }),
    React.createElement('path', { d: 'M8.5 6h7M7.4 8.2l3.4 7.4M16.6 8.2l-3.4 7.4' }),
  );
}

function createConsoleComponent(ctx, surface) {
  return function ModelSchedulerView() {
    const ref = React.useRef(null);
    React.useEffect(() => {
      const el = ref.current;
      if (!el) return undefined;
      el.className = 'ms-root ms-dsh-root';
      el.dataset.surface = surface;
      const handle = mountConsole(el, {
        hostBridge: {
          async callTool(endpoint, payload) {
            const raw = await ctx.connection.rpc.call(RPC_CHANNEL, endpoint, payload);
            if (raw && typeof raw === 'object' && raw.ok === false) {
              const errObj = raw.error && typeof raw.error === 'object' ? raw.error : null;
              const errMsg =
                (typeof errObj?.message === 'string' && errObj.message) ||
                (typeof raw.error === 'string' && raw.error) ||
                'Action failed';
              const err = new Error(errMsg);
              const code = errObj?.code || raw.code;
              if (code) err.code = code;
              const activeRuns = errObj?.details?.activeRuns || errObj?.activeRuns || raw.activeRuns;
              if (Array.isArray(activeRuns)) err.activeRuns = activeRuns;
              throw err;
            }
            if (raw && typeof raw === 'object' && 'value' in raw) {
              return raw.value ?? {};
            }
            return raw ?? {};
          },
          normalizeStatePayload: normalizeDshStatePayload,
          openExternalUrl(url) {
            try {
              const parsed = new URL(String(url));
              if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
              window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
              return true;
            } catch {
              return false;
            }
          },
          onReconnect: (cb) =>
            typeof ctx.on === 'function' ? ctx.on('connection/reset', cb) : () => {},
          getHostLocale: () => ctx.locale?.getLocale?.() || '',
          onHostLocaleChange: (cb) =>
            typeof ctx.on === 'function'
              ? ctx.on('locale/change', (snap) => cb(snap?.active || ''))
              : () => {},
        },
        platformProfile: DSH_PLATFORM_PROFILE,
        i18n: dshI18n,
        extensions: createDshExtensions,
        scoped: true,
      });
      return () => handle.dispose();
    }, []);
    return React.createElement('div', { ref, className: 'ms-root ms-dsh-root', 'data-surface': surface });
  };
}

function ToolCallSummaryCard(props) {
  const meta = props?.meta || props?.result?.meta || {};
  const label = meta.stage === 'implement' ? 'Model Scheduler · Implementation' : 'Model Scheduler · Detail Plan';
  const status = String(meta.status || 'completed');
  const winner = meta.winnerLabel ? `${meta.winnerLabel}${meta.winnerModel ? ` (${meta.winnerModel})` : ''}` : '';
  return React.createElement(
    'div',
    { className: 'ms-tool-card' },
    React.createElement('strong', null, label),
    React.createElement('span', null, [status, winner, meta.durationMs ? `${meta.durationMs}ms` : ''].filter(Boolean).join(' · ')),
  );
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.locale.register(LOCALE_NS, {
        zh: {
          panel: 'Model Scheduler',
          tabDesc: '多模型调度优先级、额度与运行追踪',
          openConsole: '打开控制台',
          bundleSummary: '多模型合规调度与优先级故障转移控制台',
        },
        en: {
          panel: 'Model Scheduler',
          tabDesc: 'Multi-model routing, quota, and run traces',
          openConsole: 'Open Console',
          bundleSummary: 'Compliant multi-model orchestrator and failover console',
        },
      }),
    'dsh-model-scheduler: locale dictionaries',
  );

  const t = ctx.locale.bind(LOCALE_NS);
  const FullPageView = createConsoleComponent(ctx, 'panel');
  const CompanionTabView = createConsoleComponent(ctx, 'sidebar-right');

  // 1. Left sidebar full-page console
  ctx.slots.inject('main', () =>
    ctx.slots.register(
      { name: 'main', key: PANEL_ID, locale: LOCALE_NS },
      FullPageView,
    ),
  );
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 25,
        locale: LOCALE_NS,
        label: () => t('panel'),
      },
      SchedulerIcon,
    ),
  );

  // 2. Right sidebar session companion tab (dockable & floatable)
  const rightTabs = ctx.get?.('sidebarRightTabs');
  if (rightTabs && typeof rightTabs.register === 'function') {
    ctx.effect(
      () =>
        rightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          keepMounted: true,
          title: () => t('panel'),
          guide: [
            {
              id: 'console',
              title: () => t('panel'),
              description: () => t('tabDesc'),
            },
          ],
        }),
      'dsh-model-scheduler: right sidebar tab type',
    );
  }
  ctx.slots.inject('sidebar.right.pane.tab', () =>
    ctx.slots.register(
      { name: 'sidebar.right.pane.tab', key: TAB_ID, locale: LOCALE_NS },
      CompanionTabView,
    ),
  );

  // 3. Plugins detail page quick entry
  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register(
      { name: 'plugins.bundle.config', key: 'dsh-model-scheduler', locale: LOCALE_NS },
      ({ view }) =>
        view === 'summary'
          ? t('bundleSummary')
          : React.createElement(
              'button',
              {
                type: 'button',
                className: 'ms-btn ms-btn-primary',
                onClick: () => ctx.get?.('layout')?.selectPanel?.(PANEL_ID),
              },
              t('openConsole'),
            ),
    ),
  );

  ctx.slots.inject('plugins.detail.actions', () =>
    ctx.slots.register(
      { name: 'plugins.detail.actions', id: 'dsh-model-scheduler-open', locale: LOCALE_NS },
      ({ subject }) =>
        subject?.kind === 'bundle' && subject?.pkg?.name === 'dsh-model-scheduler'
          ? React.createElement(
              'button',
              {
                type: 'button',
                className: 'ms-btn ms-btn-sm',
                onClick: () => ctx.get?.('layout')?.selectPanel?.(PANEL_ID),
              },
              t('openConsole'),
            )
          : null,
    ),
  );

  // 4. Optional tool call replay summary cards
  for (const toolName of ['run_detail_plan', 'run_code_implement']) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register(
        { name: 'tool.call.toolview', key: toolName, locale: LOCALE_NS },
        ToolCallSummaryCard,
      ),
    );
  }
}
