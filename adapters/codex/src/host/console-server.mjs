/**
 * Ephemeral loopback-only HTTP console server for OpenAI Codex.
 * Thin adapter wrapper over shared `#core/loopback-console-server.mjs`.
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LoopbackConsoleServer, resolveUiDir } from '#core/loopback-console-server.mjs';

function resolveDefaultUiDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolveUiDir([
    join(here, 'ui'),
    resolve(here, '..', '..', '..', '..', 'dist', 'codex', 'ui'),
    resolve(here, '..', 'ui'),
  ]);
}

export class CodexConsoleServer extends LoopbackConsoleServer {
  constructor({ service, uiDir = '', logger = null } = {}) {
    super({
      service,
      uiDir: uiDir || resolveDefaultUiDir(),
      logger,
      cookieName: 'ms_cx_session',
      unauthorizedHint:
        'Unauthorized. Ask Codex to call open_scheduler_console to obtain an authenticated session URL.',
      frameAncestors: "frame-ancestors 'self'",
      logPrefix: 'codex console-server',
    });
  }
}
