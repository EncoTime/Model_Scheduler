/**
 * Antigravity MCP App UI entry for Model_Scheduler.
 * Thin adapter wrapping the shared `mountConsole()` controller with:
 *   - @modelcontextprotocol/ext-apps transport, theming, fonts, and pinned scroll mode
 *   - Gated openLink / downloadFile capabilities
 *   - AGY-only UI extensions (Orchestrator auto-yield switch & Marketplace-aware updater)
 */

import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

import * as agyI18n from '#agy/ui/i18n.js';
import { createAgyExtensions } from '#agy/ui/agy-extensions.js';
import { mountConsole } from '#ui/controller.js';

const FALLBACK_VERSION = '3.7.1';
const app = new App({ name: 'Model_Scheduler', version: '3.7.1' }, {});

function syncPinnedScrollMode(ctx) {
  const maxH = ctx?.containerDimensions?.maxHeight;
  document.documentElement.dataset.pinnedScroll = String(!maxH);
}

function applyHostContext(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  syncPinnedScrollMode(ctx);
}

const agyHostBridge = {
  async connect() {
    await app.connect();
    const ctx = app.getHostContext?.();
    applyHostContext(ctx);
    return agyI18n.pickFirstValidLocale(ctx?.locale);
  },

  async callTool(name, args) {
    const res = await app.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const errText = res?.structuredContent?.error || res?.content?.[0]?.text || 'Action failed';
      const err = new Error(errText);
      if (res?.structuredContent?.code) err.code = res.structuredContent.code;
      if (Array.isArray(res?.structuredContent?.activeRuns)) {
        err.activeRuns = res.structuredContent.activeRuns;
      }
      throw err;
    }
    return res?.structuredContent ?? {};
  },

  async openExternalUrl(url) {
    if (app.getHostCapabilities?.()?.openLinks !== false && typeof app.openLink === 'function') {
      const openRes = await app.openLink({ url });
      return openRes !== false && !openRes?.isError;
    }
    return false;
  },

  async downloadFile({ fileName, mimeType, text }) {
    if (app.getHostCapabilities?.()?.downloadFile && typeof app.downloadFile === 'function') {
      const dlRes = await app.downloadFile({
        contents: [
          {
            type: 'resource',
            resource: {
              uri: `file:///${fileName}`,
              mimeType,
              text,
            },
          },
        ],
      });
      return !dlRes?.isError;
    }
    return false;
  },

  getHostLocale() {
    return app.getHostContext?.()?.locale || '';
  },

  onHostLocaleChange(cb) {
    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
      const validHostLocale = agyI18n.pickFirstValidLocale(ctx?.locale);
      if (validHostLocale) cb(validHostLocale);
    };
    return () => {
      app.onhostcontextchanged = undefined;
    };
  },

  onToolResult(cb) {
    app.ontoolresult = cb;
    return () => {
      app.ontoolresult = undefined;
    };
  },
};

const rootEl = document.getElementById('app') || document.body;
mountConsole(rootEl, {
  hostBridge: agyHostBridge,
  platformProfile: {
    id: 'agy',
    builtinProviderId: 'agy',
    cliDisplayOrder: ['agy', 'colab', 'codex', 'claude', 'opencode', 'dsh', 'pi'],
    dismissedUpdateStorageKey: 'ms_agy_dismissed_update_ver',
    fallbackVersion: FALLBACK_VERSION,
    renderShell: false,
    langTarget: 'document',
  },
  i18n: agyI18n,
  extensions: createAgyExtensions,
  scoped: false,
});
