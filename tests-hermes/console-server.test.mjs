import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { HermesConsoleServer } from '#hermes/host/console-server.mjs';
import { ModelSchedulerHermesService } from '#hermes/host/service.mjs';

function rawRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('HermesConsoleServer security & API', () => {
  it('enforces loopback host, ms_hm_session token-to-cookie exchange, CSRF header, and serves state API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-hermes-console-'));
    const svc = new ModelSchedulerHermesService({ dataDir: dir });
    let server = null;
    try {
      await svc.init();
      server = new HermesConsoleServer({ service: svc });
      const authUrl = await server.start();
      const port = server.port;
      const token = new URL(authUrl).searchParams.get('token');
      assert.ok(token && token.length === 64);

      const unauth = await rawRequest({ port, path: '/', headers: { Host: `127.0.0.1:${port}` } });
      assert.equal(unauth.status, 403);

      const badHost = await rawRequest({ port, path: '/health', headers: { Host: `evil.example:${port}` } });
      assert.equal(badHost.status, 403);

      const exchange = await rawRequest({ port, path: `/?token=${token}`, headers: { Host: `127.0.0.1:${port}` } });
      assert.equal(exchange.status, 302);
      assert.equal(exchange.headers.location, '/');
      const setCookie = String(exchange.headers['set-cookie'] || '');
      assert.ok(setCookie.includes('ms_hm_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Lax'));
      const cookiePair = setCookie.split(';')[0];

      const noCsrf = await rawRequest({
        port,
        method: 'POST',
        path: '/api/tool/app_get_state',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(noCsrf.status, 403);

      const stateRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/tool/app_get_state',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          Cookie: cookiePair,
          'X-MS-CSRF': '1',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(stateRes.status, 200);
      const body = JSON.parse(stateRes.body);
      assert.equal(body.ok, true);
      assert.equal(body.value.updaterStatus.updateCommand, 'hermes plugins update model-scheduler');
      assert.deepEqual(body.value.config.providers, {});
    } finally {
      if (server) await server.stop();
      await svc.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
