'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { load, iceServersFor } = require('../src/config');
const { hashPassword, verifyPassword } = require('../src/auth');
const { Store } = require('../src/store');
const { Hub } = require('../src/hub');
const { createApp } = require('../src/app');

const PW = 'p@ss$word!with`odd"chars 123';
function boot(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-l-'));
  const env = { SESSION_SECRET: 'z'.repeat(40), ADMIN_USERNAME: 'Ratiz', ADMIN_PASSWORD_HASH: hashPassword(PW), DATA_DIR: dataDir, WEB_DIR: dataDir, ...extra };
  const config = load(env);
  const store = new Store(dataDir);
  const app = createApp({ config, store, hub: new Hub({ store, iceFor: (u) => iceServersFor(config, u) }) });
  const server = http.createServer(app.handler);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
const post = (b, body, p = '/api/login') => fetch(b.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: b.base }, body: JSON.stringify(body) });

test('hash from hashPassword verifies, including special characters', () => {
  assert.ok(verifyPassword(PW, hashPassword(PW)));
  assert.ok(!verifyPassword(PW + ' ', hashPassword(PW)));
});

test('env values pasted with quotes/whitespace/newline still work; username ignores case and spaces', async () => {
  const b = await boot({ ADMIN_USERNAME: '  "Ratiz"\n', ADMIN_PASSWORD_HASH: `'${hashPassword(PW)}'\n` });
  assert.equal((await post(b, { username: ' ratiz ', password: PW })).status, 200);
  assert.equal((await post(b, { username: 'Ratiz', password: PW })).status, 200);
  b.close();
});

test('wrong username, wrong password, wrong types are all refused with the same generic message', async () => {
  const b = await boot();
  for (const body of [{ username: 'nobody', password: PW }, { username: 'Ratiz', password: 'wrong' }]) {
    const r = await post(b, body); assert.equal(r.status, 401);
    assert.equal((await r.json()).error, 'Invalid username or password');
  }
  assert.equal((await post(b, { username: 'Ratiz' })).status, 400);
  assert.equal((await post(b, { username: 1, password: 2 })).status, 400);
  b.close();
});

test('good login creates a hardened session that authenticates /api/me; logout revokes it', async () => {
  const b = await boot();
  const ok = await post(b, { username: 'Ratiz', password: PW });
  assert.equal(ok.status, 200);
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/); assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  const me = await fetch(b.base + '/api/me', { headers: { cookie } });
  assert.equal(me.status, 200); assert.equal((await me.json()).user, 'Ratiz');
  assert.equal((await fetch(b.base + '/api/me')).status, 401);
  await fetch(b.base + '/api/logout', { method: 'POST', headers: { cookie, Origin: b.base } });
  assert.equal((await fetch(b.base + '/api/me', { headers: { cookie } })).status, 401);
  b.close();
});

test('rate limit: blocks after 5 failures with a useful message + Retry-After; success before the limit resets the count', async () => {
  const b = await boot();
  for (let i = 0; i < 4; i++) await post(b, { username: 'Ratiz', password: 'bad' + i });
  assert.equal((await post(b, { username: 'Ratiz', password: PW })).status, 200); // 4 failures + success -> reset
  for (let i = 0; i < 5; i++) assert.equal((await post(b, { username: 'Ratiz', password: 'bad' + i })).status, 401);
  const blocked = await post(b, { username: 'Ratiz', password: PW });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.match((await blocked.json()).error, /minute/);
  b.close();
});

test('startup gives clear errors without printing secrets', () => {
  assert.throws(() => load({ SESSION_SECRET: 'z'.repeat(40), ADMIN_USERNAME: '', ADMIN_PASSWORD_HASH: hashPassword(PW) }), /ADMIN_USERNAME is empty/);
  const bad = 'scrypt.16384.8.1.onlythree';
  try { load({ SESSION_SECRET: 'z'.repeat(40), ADMIN_USERNAME: 'a', ADMIN_PASSWORD_HASH: bad }); assert.fail('should throw'); }
  catch (e) { assert.match(e.message, /not a valid MacLink hash/); assert.ok(!e.message.includes(bad)); }
});

test('hash-password script: hidden-input mode output verifies against the verifier', () => {
  const r = spawnSync('node', [path.join(__dirname, '..', 'scripts', 'hash-password.js')], { input: `${PW}\n${PW}\n`, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(verifyPassword(PW, r.stdout.trim()));
});
