/**
 * Ephemeral loopback-only HTTP console server for Pi Coding Agent.
 * Thin adapter wrapper over shared `#core/loopback-console-server.mjs`.
 */

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LoopbackConsoleServer, resolveUiDir } from '#core/loopback-console-server.mjs';

function resolveDefaultUiDir() {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolveUiDir([
    join(here, '..', 'ui'),
    resolve(here, '..', '..', '..', '..', 'dist', 'pi', 'ui'),
    join(here, 'ui'),
  ]);
}

export class PiConsoleServer extends LoopbackConsoleServer {
  constructor({ service, uiDir = '', logger = null } = {}) {
    super({
      service,
      uiDir: uiDir || resolveDefaultUiDir(),
      logger,
      cookieName: 'ms_pi_session',
      unauthorizedHint:
        'Unauthorized. Run /ms in Pi or call open_scheduler_console to obtain an authenticated session URL.',
      frameAncestors: "frame-ancestors 'self'",
      logPrefix: 'pi console-server',
    });
  }
}
