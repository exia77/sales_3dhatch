'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('../store');
const { createApp } = require('../server');

const PASSWORD = 'correct horse';
const HOUR = 60 * 60 * 1000;

async function start(t, file = ':memory:') {
  const clock = { ms: Date.now() };
  const store = openStore(file, { now: () => new Date(clock.ms) });
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, { body, cookie, type = 'application/json' } = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body && { 'Content-Type': type }), ...(cookie && { Cookie: cookie }) },
      body: body && JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    const json = /json/.test(res.headers.get('content-type') ?? '') ? await res.json() : await res.arrayBuffer();
    return { status: res.status, set, cookie: set?.split(';')[0], json, location: res.headers.get('location') };
  };
  const setup = (over) => call('POST', '/api/setup', { body: { username: 'Owner', password: PASSWORD, ...over } });
  const login = (over) => call('POST', '/api/login', { body: { username: 'owner', password: PASSWORD, ...over } });
  const works = async (cookie) => (await call('GET', '/api/products', { cookie })).status === 200;
  return { clock, store, call, setup, login, works };
}

test('every API call and download is locked until signed in', async (t) => {
  const { call } = await start(t);
  const locked = [['GET', '/api/products'], ['POST', '/api/products'], ['PUT', '/api/products/1'], ['POST', '/api/products/1/archive'],
    ['POST', '/api/products/1/stock'], ['GET', '/api/products/1/movements'], ['GET', '/api/sales'], ['POST', '/api/sales'],
    ['POST', '/api/sales/1/void'], ['GET', '/api/settings'], ['PUT', '/api/settings'], ['POST', '/api/password']];
  for (const [method, url] of locked) {
    for (const cookie of [undefined, 'hatch_session=', 'hatch_session=made-up']) {
      const res = await call(method, url, { cookie, body: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${method} ${url}`);
    }
  }
  for (const url of ['/export/sales.csv', '/export/inventory.csv', '/export/backup.db']) {
    const res = await call('GET', url);
    assert.deepEqual([res.status, res.location], [302, '/']);
  }
});

test('setup works once, then only the right password signs in', async (t) => {
  const { call, setup, login, works } = await start(t);
  assert.equal((await call('GET', '/api/session')).json.setupNeeded, true);
  assert.equal((await setup({ password: 'short' })).status, 400);
  assert.equal((await setup({ username: 'ab' })).status, 400);
  const results = await Promise.all([setup(), setup({ username: 'Intruder' })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await setup({ username: 'Intruder' })).status, 409);
  assert.equal((await call('GET', '/api/session')).json.setupNeeded, false);

  const username = results.find((r) => r.status === 200).json.username;
  assert.ok(await works((await login({ username: username.toUpperCase() })).cookie));
  const wrong = [await login({ username, password: 'wrong password' }), await login({ username: 'nobody' })];
  assert.deepEqual(wrong.map((r) => [r.status, r.json.error, r.set]), Array(2).fill([400, 'Wrong username or password.', null]));
});

test('"Remember me" lasts 30 days; without it the cookie ends with the browser', async (t) => {
  const { clock, setup, login, works } = await start(t);
  await setup();
  const kept = await login({ remember: true });
  const brief = await login();
  assert.match(kept.set, /HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  assert.match(brief.set, /HttpOnly; SameSite=Strict$/);
  clock.ms += 13 * HOUR;
  assert.equal(await works(brief.cookie), false);
  assert.equal(await works(kept.cookie), true);
  clock.ms += 31 * 24 * HOUR;
  assert.equal(await works(kept.cookie), false);
});

test('using the app keeps a session going', async (t) => {
  const { clock, call, setup, login } = await start(t);
  await setup();
  const brief = await login();
  const kept = await login({ remember: true });
  for (let i = 0; i < 4; i++) {
    clock.ms += 7 * HOUR;
    assert.equal((await call('GET', '/api/products', { cookie: brief.cookie })).status, 200);
  }
  assert.equal((await call('GET', '/api/products', { cookie: kept.cookie })).set, null);
  clock.ms += 16 * 24 * HOUR;
  assert.match((await call('GET', '/api/products', { cookie: kept.cookie })).set, /Max-Age=2592000/);
});

test('signing out ends that session on the server', async (t) => {
  const { call, setup, login, works } = await start(t);
  await setup();
  const [a, b] = [await login({ remember: true }), await login({ remember: true })];
  assert.match((await call('POST', '/api/logout', { cookie: a.cookie, body: {} })).set, /Max-Age=0/);
  assert.deepEqual([await works(a.cookie), await works(b.cookie)], [false, true]);
});

test('too many wrong passwords causes a wait, even when sent at once', async (t) => {
  const { clock, setup, login } = await start(t);
  await setup();
  const codes = (await Promise.all(Array.from({ length: 8 }, () => login({ password: 'wrong password' })))).map((r) => r.status);
  assert.deepEqual(codes.sort(), [400, 400, 400, 400, 400, 429, 429, 429]);
  assert.equal((await login()).status, 429);
  clock.ms += 61 * 1000;
  assert.equal((await login()).status, 200);
});

test('changing the password needs the current one and signs out other devices', async (t) => {
  const { call, setup, login, works } = await start(t);
  const here = await setup();
  const other = await login({ remember: true });
  const change = (body) => call('POST', '/api/password', { cookie: here.cookie, body });
  assert.equal((await change({ current: 'wrong password', password: 'new password 1' })).status, 400);
  assert.equal((await change({ current: PASSWORD, password: 'short' })).status, 400);
  assert.ok(await works(other.cookie));
  assert.equal((await change({ current: PASSWORD, password: 'new password 1' })).status, 200);
  assert.deepEqual([await works(here.cookie), await works(other.cookie)], [true, false]);
  assert.equal((await login()).status, 400);
  assert.equal((await login({ password: 'new password 1' })).status, 200);
});

test('other websites cannot post forms to sign in or out', async (t) => {
  const { call, setup } = await start(t);
  const { cookie } = await setup();
  for (const url of ['/api/login', '/api/logout', '/api/setup', '/api/password']) {
    assert.equal((await call('POST', url, { cookie, body: {}, type: 'text/plain' })).status, 415, url);
  }
});

test('the database holds no plain passwords or tokens, and backups hold no sessions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '3dhatch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { store, call, setup } = await start(t, path.join(dir, '3dhatch.db'));
  const { cookie } = await setup();
  const raw = Buffer.concat(fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f)))).toString('latin1');
  assert.ok(!raw.includes(PASSWORD));
  assert.ok(!raw.includes(cookie.split('=')[1]));
  const file = path.join(dir, 'copy.db');
  fs.writeFileSync(file, Buffer.from((await call('GET', '/export/backup.db', { cookie })).json));
  const copy = new DatabaseSync(file);
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
  copy.close();
  assert.ok(store.auth.session(cookie.split('=')[1]));
});
