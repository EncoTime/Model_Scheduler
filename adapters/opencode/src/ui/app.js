/**
 * OpenCode v2 Browser Console Entry for `opencode-model-scheduler`.
 * Connects to the local authenticated loopback server (`POST /api/tool/:name`)
 * and adapts system light/dark theme changes dynamically.
 */

import * as opencodeI18n from '#opencode/ui/i18n.js';
import {
  FALLBACK_VERSION,
  OPENCODE_PLATFORM_PROFILE,
  createOpencodeExtensions,
} from '#opencode/ui/opencode-extensions.js';
import { mountConsole } from '#ui/controller.js';

function syncSystemTheme() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  syncSystemTheme();
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', syncSystemTheme);
  }
}

const opencodeHostBridge = {
  async connect() {
    syncSystemTheme();
    return opencodeI18n.pickFirstValidLocale(
      typeof navigator !== 'undefined' ? navigator.language : '',
      typeof navigator !== 'undefined' ? navigator.languages : null,
    );
  },

  async callTool(name, args = {}) {
    const res = await fetch(`/api/tool/${encodeURIComponent(name)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-MS-CSRF': '1',
      },
      body: JSON.stringify(args && typeof args === 'object' ? args : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) {
      const err = new Error(json?.error || `HTTP ${res.status}`);
      if (json?.code) err.code = json.code;
      if (Array.isArray(json?.activeRuns)) err.activeRuns = json.activeRuns;
      throw err;
    }
    return json?.value ?? {};
  },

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

  downloadFile({ fileName, mimeType, text }) {
    try {
      const blob = new Blob([String(text ?? '')], { type: mimeType || 'application/octet-stream' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = String(fileName || 'download.txt');
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      return true;
    } catch {
      return false;
    }
  },

  getHostLocale() {
    return opencodeI18n.pickFirstValidLocale(
      typeof navigator !== 'undefined' ? navigator.language : '',
      typeof navigator !== 'undefined' ? navigator.languages : null,
    );
  },

  onHostLocaleChange(cb) {
    const handler = () => {
      const loc = opencodeI18n.pickFirstValidLocale(
        typeof navigator !== 'undefined' ? navigator.language : '',
        typeof navigator !== 'undefined' ? navigator.languages : null,
      );
      if (loc) cb(loc);
    };
    window.addEventListener('languagechange', handler);
    return () => window.removeEventListener('languagechange', handler);
  },
};

const rootEl = document.getElementById('app') || document.body;
mountConsole(rootEl, {
  hostBridge: opencodeHostBridge,
  platformProfile: {
    ...OPENCODE_PLATFORM_PROFILE,
    fallbackVersion: FALLBACK_VERSION,
  },
  i18n: opencodeI18n,
  extensions: createOpencodeExtensions,
  scoped: false,
});
