/**
 * Shared ephemeral loopback-only HTTP console server (`127.0.0.1:0`).
 * Serves the shared 9-tab `#ui/controller.js` console with:
 *   - Short-lived single-use `?token=` exchange codes (deleted immediately on redemption)
 *   - Separate long-lived session token stored only in `HttpOnly; SameSite=Lax; Path=/` cookie
 *     (or accepted via explicit `X-MS-Token` header for programmatic callers)
 *   - Strict Host allowlist (`127.0.0.1:<port>` / `localhost:<port>`)
 *   - Fetch Metadata (`Sec-Fetch-Site`), Origin & `X-MS-CSRF: 1` protection on POST API routes
 *   - Strict CSP, CORP, COOP, Referrer-Policy, Permissions-Policy & X-Content-Type-Options headers
 */

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { safeShortMessage } from './redactor.mjs';

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const EXCHANGE_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_EXCHANGE_CODES = 64;
const SAFE_LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/(?:\?token=[0-9a-f]{64})?$/u;

export function isSafeLoopbackConsoleUrl(url) {
  const safe = String(url || '').trim();
  if (!SAFE_LOOPBACK_URL_RE.test(safe)) return false;
  try {
    const parsed = new URL(safe);
    const portNum = Number(parsed.port);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && portNum >= 1 && portNum <= 65535;
  } catch {
    return false;
  }
}

export function openLoopbackUrlInBrowser(url) {
  const safe = String(url || '').trim();
  if (!isSafeLoopbackConsoleUrl(safe)) return false;
  try {
    let child;
    if (process.platform === 'darwin') {
      child = spawn('open', [safe], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
      const rundll32 = join(sysRoot, 'System32', 'rundll32.exe');
      const bin = existsSync(rundll32) ? rundll32 : 'rundll32.exe';
      child = spawn(bin, ['url.dll,FileProtocolHandler', safe], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child = spawn('xdg-open', [safe], { detached: true, stdio: 'ignore' });
    }
    child.once('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function resolveUiDir(candidates = []) {
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'index.html')) && existsSync(join(dir, 'console.js'))) {
      return dir;
    }
  }
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0] || '';
}

function safeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(rawHeader = '') {
  const out = Object.create(null);
  const str = String(rawHeader || '');
  if (!str) return out;
  for (const part of str.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function buildSecurityHeaders(frameAncestors = "frame-ancestors 'self'") {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Cache-Control': 'no-store',
    Vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "img-src 'self' data:",
      "object-src 'none'",
      "base-uri 'none'",
      frameAncestors,
    ].join('; '),
  };
}

function sendText(res, status, contentType, body, { frameAncestors, extraHeaders = {} } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    ...buildSecurityHeaders(frameAncestors),
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
    ...extraHeaders,
  });
  res.end(buf);
}

function sendJson(res, status, payload, opts = {}) {
  sendText(res, status, 'application/json; charset=utf-8', JSON.stringify(payload), opts);
}

async function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let total = 0;
    let settled = false;
    const chunks = [];
    const fail = (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        req.pause();
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolveBody({});
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on('error', fail);
    req.on('aborted', () => {
      const err = new Error('Request aborted');
      err.statusCode = 400;
      fail(err);
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        const err = new Error('Client closed connection');
        err.statusCode = 400;
        fail(err);
      }
    });
  });
}

export class LoopbackConsoleServer {
  constructor({
    service,
    uiDir = '',
    logger = null,
    cookieName = 'ms_session',
    unauthorizedHint = 'Unauthorized. Request a fresh console URL to continue.',
    frameAncestors = "frame-ancestors 'self'",
    logPrefix = 'console-server',
    exchangeCodeTtlMs = EXCHANGE_CODE_TTL_MS,
  } = {}) {
    this.service = service;
    this.uiDir = uiDir;
    this.logger = logger;
    this.cookieName = cookieName;
    this.unauthorizedHint = unauthorizedHint;
    this.frameAncestors = frameAncestors;
    this.logPrefix = logPrefix;
    this.exchangeCodeTtlMs = exchangeCodeTtlMs;
    this.sessionToken = randomBytes(32).toString('hex');
    this._exchangeCodes = new Map();
    this.server = null;
    this._pendingServer = null;
    this._resolvePendingStart = null;
    this._stopGeneration = 0;
    this.port = 0;
    this.startPromise = null;
    this._assetsCache = null;
  }

  isAllowedHost(rawHost = '') {
    const host = String(rawHost || '').trim().toLowerCase();
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  isAllowedOrigin(rawOrigin = '') {
    if (!rawOrigin) return false;
    const origin = String(rawOrigin).trim().toLowerCase();
    return origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
  }

  _pruneExchangeCodes(now = Date.now()) {
    for (const [code, expiresAt] of this._exchangeCodes.entries()) {
      if (expiresAt <= now) {
        this._exchangeCodes.delete(code);
      }
    }
    while (this._exchangeCodes.size >= MAX_EXCHANGE_CODES) {
      const oldestKey = this._exchangeCodes.keys().next().value;
      if (oldestKey === undefined) break;
      this._exchangeCodes.delete(oldestKey);
    }
  }

  _consumeExchangeCode(candidate) {
    const now = Date.now();
    this._pruneExchangeCodes(now);
    let matchedKey = null;
    for (const [code, expiresAt] of this._exchangeCodes.entries()) {
      if (expiresAt > now && safeTokenEqual(candidate, code)) {
        matchedKey = code;
      }
    }
    if (matchedKey !== null) {
      this._exchangeCodes.delete(matchedKey);
      return true;
    }
    return false;
  }

  issueAuthUrl() {
    if (!this.port) return '';
    const now = Date.now();
    this._pruneExchangeCodes(now);
    const code = randomBytes(32).toString('hex');
    this._exchangeCodes.set(code, now + this.exchangeCodeTtlMs);
    return `http://127.0.0.1:${this.port}/?token=${code}`;
  }

  getAuthUrl() {
    return this.issueAuthUrl();
  }

  getBaseUrl() {
    if (!this.port) return '';
    return `http://127.0.0.1:${this.port}`;
  }

  async _loadAssets() {
    if (this._assetsCache) return this._assetsCache;
    const fallbackHtml =
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Model Scheduler</title><link rel="stylesheet" href="/console.css"></head><body><div id="app">Model Scheduler UI assets not built yet.</div><script src="/console.js"></script></body></html>';
    if (!this.uiDir) {
      this._assetsCache = { html: fallbackHtml, js: Buffer.from('', 'utf8'), css: Buffer.from('', 'utf8') };
      return this._assetsCache;
    }
    const indexPath = join(this.uiDir, 'index.html');
    const jsPath = join(this.uiDir, 'console.js');
    const cssPath = join(this.uiDir, 'console.css');
    const [html, js, css] = await Promise.all([
      existsSync(indexPath) ? readFile(indexPath, 'utf8') : fallbackHtml,
      existsSync(jsPath) ? readFile(jsPath) : Buffer.from('', 'utf8'),
      existsSync(cssPath) ? readFile(cssPath) : Buffer.from('', 'utf8'),
    ]);
    this._assetsCache = { html, js, css };
    return this._assetsCache;
  }

  _redactError(rawErr, fallback = 'Action failed') {
    const secrets = this.service?.store?.getAllSecretValues?.() || [];
    const text = rawErr instanceof Error ? rawErr.message : String(rawErr || fallback);
    return safeShortMessage(text || fallback, secrets, 400);
  }

  _logError(message) {
    const safeMsg = this._redactError(message, 'Internal server error');
    if (typeof this.logger?.log === 'function') {
      this.logger.error('plugin', 'console.request_error', safeMsg);
    } else {
      this.logger?.error?.(`${this.logPrefix} error: ${safeMsg}`);
    }
  }

  _hasValidAuth(req) {
    const headerToken = String(req.headers['x-ms-token'] || '').trim();
    if (headerToken && safeTokenEqual(headerToken, this.sessionToken)) {
      return { ok: true, viaHeader: true };
    }
    const cookies = parseCookies(req.headers.cookie || '');
    const cookieToken = cookies[this.cookieName] || '';
    if (cookieToken && safeTokenEqual(cookieToken, this.sessionToken)) {
      return { ok: true, viaHeader: false };
    }
    return { ok: false, viaHeader: false };
  }

  async _handleRequest(req, res) {
    const hdrOpts = { frameAncestors: this.frameAncestors };

    if (!this.isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' }, hdrOpts);
      return;
    }

    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    const fetchMode = String(req.headers['sec-fetch-mode'] || '').trim().toLowerCase();
    if (fetchSite === 'cross-site' && !(req.method === 'GET' && fetchMode === 'navigate')) {
      sendJson(res, 403, { ok: false, error: 'Forbidden cross-site request' }, hdrOpts);
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad request URL' }, hdrOpts);
      return;
    }

    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true }, hdrOpts);
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      const qToken = url.searchParams.get('token');
      if (qToken !== null) {
        if (!this._consumeExchangeCode(qToken)) {
          sendJson(res, 403, { ok: false, error: 'Invalid or expired console token' }, hdrOpts);
          return;
        }
        res.writeHead(302, {
          ...buildSecurityHeaders(this.frameAncestors),
          'Set-Cookie': `${this.cookieName}=${encodeURIComponent(this.sessionToken)}; HttpOnly; SameSite=Lax; Path=/`,
          Location: '/',
        });
        res.end();
        return;
      }

      if (!this._hasValidAuth(req).ok) {
        sendText(res, 403, 'text/plain; charset=utf-8', this.unauthorizedHint, hdrOpts);
        return;
      }

      const assets = await this._loadAssets();
      sendText(res, 200, 'text/html; charset=utf-8', assets.html, hdrOpts);
      return;
    }

    if (req.method === 'GET' && pathname === '/console.js') {
      if (!this._hasValidAuth(req).ok) {
        sendJson(res, 403, { ok: false, error: 'Unauthorized' }, hdrOpts);
        return;
      }
      const assets = await this._loadAssets();
      sendText(res, 200, 'application/javascript; charset=utf-8', assets.js, hdrOpts);
      return;
    }

    if (req.method === 'GET' && pathname === '/console.css') {
      if (!this._hasValidAuth(req).ok) {
        sendJson(res, 403, { ok: false, error: 'Unauthorized' }, hdrOpts);
        return;
      }
      const assets = await this._loadAssets();
      sendText(res, 200, 'text/css; charset=utf-8', assets.css, hdrOpts);
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/api/tool/')) {
      const auth = this._hasValidAuth(req);
      if (!auth.ok) {
        sendJson(res, 403, { ok: false, error: 'Unauthorized' }, hdrOpts);
        return;
      }
      const origin = String(req.headers.origin || '').trim();
      if (origin && !this.isAllowedOrigin(origin)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden origin' }, hdrOpts);
        return;
      }
      if (!auth.viaHeader) {
        if (!origin && fetchSite && fetchSite !== 'same-origin') {
          sendJson(res, 403, { ok: false, error: 'Forbidden request source' }, hdrOpts);
          return;
        }
        if (String(req.headers['x-ms-csrf'] || '') !== '1') {
          sendJson(res, 403, { ok: false, error: 'Missing CSRF guard header' }, hdrOpts);
          return;
        }
      }

      let endpoint = '';
      try {
        endpoint = decodeURIComponent(pathname.slice('/api/tool/'.length)).trim();
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid endpoint encoding' }, hdrOpts);
        return;
      }
      if (!endpoint || !endpoint.startsWith('app_')) {
        sendJson(res, 400, { ok: false, error: 'Invalid endpoint' }, hdrOpts);
        return;
      }

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err?.statusCode || 400;
        const extraHeaders = status === 413 ? { Connection: 'close' } : {};
        sendJson(
          res,
          status,
          { ok: false, error: this._redactError(err, 'Bad JSON body') },
          { ...hdrOpts, extraHeaders },
        );
        return;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'JSON body must be an object' }, hdrOpts);
        return;
      }

      try {
        const result = await this.service.callAppEndpoint(endpoint, body);
        sendJson(res, 200, { ok: true, value: result }, hdrOpts);
      } catch (err) {
        const code = err?.code || '';
        const status = code === 'CONFIG_LOCKED_WHILE_RUNNING' || code === 'CONFIG_LOCKED' ? 409 : 400;
        sendJson(
          res,
          status,
          {
            ok: false,
            error: this._redactError(err, 'Action failed'),
            ...(code ? { code } : {}),
            ...(Array.isArray(err?.activeRuns) ? { activeRuns: err.activeRuns } : {}),
          },
          hdrOpts,
        );
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' }, hdrOpts);
  }

  async start() {
    if (this.server && this.port) return this.issueAuthUrl();
    if (!this.startPromise) {
      const stopGen = this._stopGeneration;
      const pending = new Promise((resolveStart, rejectStart) => {
        const server = createServer((req, res) => {
          Promise.resolve(this._handleRequest(req, res)).catch((err) => {
            this._logError(err);
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: 'Internal server error' }, { frameAncestors: this.frameAncestors });
            } else {
              res.end();
            }
          });
        });
        server.headersTimeout = 15_000;
        server.requestTimeout = 60_000;
        server.keepAliveTimeout = 5_000;

        this._pendingServer = server;
        this._resolvePendingStart = resolveStart;

        server.once('error', (err) => {
          if (this._pendingServer === server) this._pendingServer = null;
          if (this._resolvePendingStart === resolveStart) this._resolvePendingStart = null;
          if (this.startPromise === pending) this.startPromise = null;
          rejectStart(err);
        });

        server.listen(0, '127.0.0.1', () => {
          if (this._pendingServer === server) this._pendingServer = null;
          if (this._resolvePendingStart === resolveStart) this._resolvePendingStart = null;
          if (stopGen !== this._stopGeneration) {
            server.close(() => {});
            server.closeAllConnections?.();
            if (this.startPromise === pending) this.startPromise = null;
            resolveStart();
            return;
          }
          const addr = server.address();
          this.server = server;
          this.port = typeof addr === 'object' && addr ? addr.port : 0;
          if (this.startPromise === pending) this.startPromise = null;
          resolveStart();
        });
      });
      this.startPromise = pending;
    }
    await this.startPromise;
    return this.port ? this.issueAuthUrl() : '';
  }

  async stop() {
    this._stopGeneration++;
    const server = this.server || this._pendingServer;
    const resolvePendingStart = this._resolvePendingStart;
    this.server = null;
    this._pendingServer = null;
    this._resolvePendingStart = null;
    this.port = 0;
    this.startPromise = null;
    this._exchangeCodes.clear();
    if (!server) {
      resolvePendingStart?.();
      return;
    }
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
    resolvePendingStart?.();
  }
}
