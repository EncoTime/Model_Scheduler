/**
 * Ephemeral loopback-only HTTP console server for Hermes Agent.
 * Thin adapter wrapper over shared `#core/loopback-console-server.mjs`.
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LoopbackConsoleServer, resolveUiDir } from '#core/loopback-console-server.mjs';

function resolveDefaultUiDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolveUiDir([
    join(here, '..', 'ui'),
    resolve(here, '..', '..', '..', '..', 'dist', 'hermes', 'ui'),
    join(here, 'ui'),
  ]);
}

export class HermesConsoleServer extends LoopbackConsoleServer {
  constructor({ service, uiDir = '', logger = null } = {}) {
    super({
      service,
      uiDir: uiDir || resolveDefaultUiDir(),
      logger,
      cookieName: 'ms_hm_session',
      unauthorizedHint:
        'Unauthorized. Run /ms in Hermes or call open_scheduler_console to obtain an authenticated session URL.',
      frameAncestors: "frame-ancestors 'self'",
      logPrefix: 'hermes console-server',
    });
  }
}
