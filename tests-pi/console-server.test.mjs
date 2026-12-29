import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { PiConsoleServer } from '#pi/host/console-server.mjs';
import { ModelSchedulerPiService } from '#pi/host/service.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-pi-http-'));
  tempDirs.push(dir);
  return dir;
}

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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('PiConsoleServer security & API', () => {
  it('enforces loopback host, ms_pi_session token-to-cookie exchange, CSRF header, and serves state API', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerPiService({ dataDir: dir });
    await service.init();
    const server = new PiConsoleServer({ service });

    try {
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
      assert.ok(setCookie.includes('ms_pi_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Lax'));
      const cookiePair = setCookie.split(';')[0];

      const replay = await rawRequest({
        port,
        path: `/?token=${token}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(replay.status, 403);

      const htmlRes = await rawRequest({
        port,
        path: '/',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair },
      });
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers['content-security-policy']);
      assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');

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
      const payload = JSON.parse(stateRes.body);
      assert.equal(payload.ok, true);
      assert.equal(payload.value.config.providers.pi.cli, 'pi');
    } finally {
      await server.stop();
      await service.shutdown();
    }
  });
});
