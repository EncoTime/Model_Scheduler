/**
 * Ephemeral loopback-only HTTP console server for OpenCode v2.
 * Thin adapter wrapper over shared `#core/loopback-console-server.mjs`.
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LoopbackConsoleServer, resolveUiDir } from '#core/loopback-console-server.mjs';

function resolveDefaultUiDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolveUiDir([
    join(here, 'ui'),
    resolve(here, '..', '..', '..', '..', 'dist', 'opencode', 'dist', 'ui'),
    resolve(here, '..', 'ui'),
  ]);
}

export class OpencodeConsoleServer extends LoopbackConsoleServer {
  constructor({ service, uiDir = '', logger = null } = {}) {
    super({
      service,
      uiDir: uiDir || resolveDefaultUiDir(),
      logger,
      cookieName: 'ms_oc_session',
      unauthorizedHint:
        'Unauthorized. Open Model Scheduler from OpenCode (/ms) to obtain an authenticated session URL.',
      frameAncestors:
        "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* tauri://localhost https://tauri.localhost",
      logPrefix: 'console-server',
    });
  }
}
