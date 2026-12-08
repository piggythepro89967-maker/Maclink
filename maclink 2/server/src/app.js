'use strict';
const fs = require('fs');
const path = require('path');
const { verifyPassword, normalizeUser, safeEqual, Sessions, RateLimiter, parseCookies } = require('./auth');
const { iceServersFor } = require('./config');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const COOKIE = 'maclink_session';

function createApp({ config, store, hub }) {
  const sessions = new Sessions(config.secret);
  const loginIp = new RateLimiter(5, 15 * 60 * 1000);
  const loginGlobal = new RateLimiter(30, 15 * 60 * 1000);

  const clientIp = (req) => {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    return (config.prod && xff.length ? xff[xff.length - 1] : req.socket.remoteAddress) || 'unknown';
  };
  const userFromRequest = (req) => {
    const s = sessions.verify(parseCookies(req.headers.cookie)[COOKIE]);
    return s ? s.user : null;
  };
  const sameOrigin = (req) => {
    try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
  };

  function secure(res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), keyboard-map=(self)');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (config.prod) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  function json(res, status, obj, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(obj));
  }
  function readJson(req, limit = 4096) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('bad json')); } });
      req.on('error', reject);
    });
  }
  const cookie = (value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${config.prod ? '; Secure' : ''}`;

  async function api(req, res, url) {
    const m = req.method;
    if (m !== 'GET' && !sameOrigin(req)) return json(res, 403, { error: 'bad origin' });

    if (m === 'POST' && url.pathname === '/api/login') {
      const ip = clientIp(req);
      if (!loginIp.allowed(ip) || !loginGlobal.allowed('all')) {
        const wait = Math.max(loginIp.retryAfterSec(ip), loginGlobal.retryAfterSec('all'));
        console.warn(`[login] blocked by rate limit (retry in ${wait}s)`);
        return json(res, 429, { error: `Too many failed attempts. Try again in about ${Math.ceil(wait / 60)} minute(s).` }, { 'Retry-After': String(wait) });
      }
      let body; try { body = await readJson(req); } catch { return json(res, 400, { error: 'Bad login request.' }); }
      if (!body || typeof body.username !== 'string' || typeof body.password !== 'string') {
        return json(res, 400, { error: 'Enter both a username and a password.' });
      }
      const userOk = safeEqual(normalizeUser(body.username), normalizeUser(config.adminUser));
      const passOk = verifyPassword(body.password, config.adminHash); // always run: constant-ish time
      if (!(userOk && passOk)) {
        loginIp.record(ip); loginGlobal.record('all');
        console.warn(`[login] failed: ${userOk ? 'password' : 'username'} did not match (${loginIp._recent(ip).length}/${loginIp.max} failures from this address)`);
        return json(res, 401, { error: 'Invalid username or password' });
      }
      loginIp.reset(ip); // a successful owner login clears that address's failure count
      return json(res, 200, { ok: true, user: config.adminUser }, { 'Set-Cookie': cookie(sessions.create(config.adminUser), 12 * 3600) });
    }
    if (m === 'POST' && url.pathname === '/api/logout') {
      sessions.revoke(parseCookies(req.headers.cookie)[COOKIE]);
      return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
    }

    const user = userFromRequest(req);
    if (!user) return json(res, 401, { error: 'Not signed in' });

    if (m === 'GET' && url.pathname === '/api/me') return json(res, 200, { user });
    if (m === 'GET' && url.pathname === '/api/ice') return json(res, 200, { iceServers: iceServersFor(config, user) });
    if (m === 'GET' && url.pathname === '/api/devices') return json(res, 200, { devices: hub.devicesView() });
    if (m === 'POST' && url.pathname === '/api/pairing-code') return json(res, 200, store.createPairingCode());
    const del = url.pathname.match(/^\/api\/devices\/([a-f0-9]{16})$/);
    if (m === 'DELETE' && del) return json(res, 200, { ok: hub.revokeDevice(del[1]) });
    return json(res, 404, { error: 'not found' });
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
    if (rel.includes('\0')) { res.writeHead(400); return res.end(); }
    if (rel.endsWith('/')) rel += 'index.html';
    const root = path.resolve(config.webDir);
    const file = path.resolve(root, '.' + path.sep + rel);
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300' });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  function handler(req, res) {
    secure(res);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (config.prod && req.headers['x-forwarded-proto'] === 'http') {
      res.writeHead(308, { Location: `https://${req.headers.host}${req.url}` });
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) {
      return api(req, res, url).catch((e) => { console.error('[api]', e); if (!res.headersSent) json(res, 500, { error: 'server error' }); });
    }
    serveStatic(req, res, url);
  }

  return { handler, userFromRequest, sameOrigin, clientIp };
}

module.exports = { createApp };
