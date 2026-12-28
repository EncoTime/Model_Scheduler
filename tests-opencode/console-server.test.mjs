import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { OpencodeConsoleServer } from '#opencode/host/console-server.mjs';
import { ModelSchedulerOpencodeService } from '#opencode/host/service.mjs';
import { isSafeLoopbackConsoleUrl, openLoopbackUrlInBrowser } from '#core/loopback-console-server.mjs';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ms-oc-http-'));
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

describe('OpencodeConsoleServer security & API', () => {
  it('enforces loopback host, token-to-cookie exchange, CSRF header, and serves state API', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    const server = new OpencodeConsoleServer({ service });

    try {
      const authUrl = await server.start();
      const port = server.port;
      const parsed = new URL(authUrl);
      const token = parsed.searchParams.get('token');
      assert.ok(token && token.length === 64);

      // Unauthenticated root denied
      const unauth = await rawRequest({
        port,
        path: '/',
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(unauth.status, 403);

      // Wrong Host header denied
      const badHost = await rawRequest({
        port,
        path: `/health`,
        headers: { Host: `evil.example:${port}` },
      });
      assert.equal(badHost.status, 403);

      // Invalid token denied
      const badTok = await rawRequest({
        port,
        path: '/?token=wrong',
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(badTok.status, 403);

      // Valid token redirects 302 with HttpOnly SameSite=Lax cookie
      const exchange = await rawRequest({
        port,
        path: `/?token=${token}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(exchange.status, 302);
      assert.equal(exchange.headers.location, '/');
      const setCookie = String(exchange.headers['set-cookie'] || '');
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Lax'));
      const cookiePair = setCookie.split(';')[0];

      // Single-use exchange code replay must be rejected
      const replay = await rawRequest({
        port,
        path: `/?token=${token}`,
        headers: { Host: `127.0.0.1:${port}` },
      });
      assert.equal(replay.status, 403);

      // Authenticated root returns HTML + CSP headers
      const htmlRes = await rawRequest({
        port,
        path: '/',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair },
      });
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers['content-security-policy']);
      assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');

      // POST without CSRF header rejected
      const noCsrf = await rawRequest({
        port,
        method: 'POST',
        path: '/api/tool/app_get_state',
        headers: {
          Host: `127.0.0.1:${port}`,
          Cookie: cookiePair,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(noCsrf.status, 403);

      // Cross-origin POST rejected
      const badOrigin = await rawRequest({
        port,
        method: 'POST',
        path: '/api/tool/app_get_state',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://attacker.example',
          Cookie: cookiePair,
          'X-MS-CSRF': '1',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(badOrigin.status, 403);

      // Valid CSRF + Cookie succeeds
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
      assert.equal(payload.value.config.providers.opencode.cli, 'opencode');

      // JSON array body rejected with 400
      const arrRes = await rawRequest({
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
        body: '[]',
      });
      assert.equal(arrRes.status, 400);

      // Active-run config lock returns HTTP 409
      const origActive = service.router.getActiveRunsSummary;
      service.router.getActiveRunsSummary = () => [{ id: 'r1', stage: 'plan' }];
      const lockRes = await rawRequest({
        port,
        method: 'POST',
        path: '/api/tool/app_save_routing',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          Cookie: cookiePair,
          'X-MS-CSRF': '1',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      service.router.getActiveRunsSummary = origActive;
      assert.equal(lockRes.status, 409);
      assert.equal(JSON.parse(lockRes.body).code, 'CONFIG_LOCKED_WHILE_RUNNING');
    } finally {
      await server.stop();
      await service.shutdown();
    }
  });

  it('issues distinct concurrent codes, settles start() on immediate stop(), and validates loopback URLs', async () => {
    const dir = await makeTempDir();
    const service = new ModelSchedulerOpencodeService({ dataDir: dir });
    await service.init();
    const server = new OpencodeConsoleServer({ service });
    try {
      const [u1, u2] = await Promise.all([server.start(), server.start()]);
      assert.notEqual(new URL(u1).searchParams.get('token'), new URL(u2).searchParams.get('token'));
      await server.stop();

      // Immediate stop() during start() must settle cleanly instead of hanging
      const startPromise = server.start();
      await server.stop();
      const settled = await Promise.race([
        startPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 1000)),
      ]);
      assert.equal(settled, true);

      assert.equal(isSafeLoopbackConsoleUrl('https://evil.example/?token=' + 'a'.repeat(64)), false);
      assert.equal(isSafeLoopbackConsoleUrl('http://127.0.0.1:4321/?token=abc&calc.exe'), false);
      assert.equal(openLoopbackUrlInBrowser('http://127.0.0.1:4321/?token=' + 'a'.repeat(64) + ';id'), false);
    } finally {
      await server.stop();
      await service.shutdown();
    }
  });
});
