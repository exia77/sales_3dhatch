'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { totp } = require('../auth');
const { dailyBackup } = require('../backups');
const { openFile } = require('../db');
const { openStore } = require('../store');
const { createApp, readPublicUrl } = require('../server');
const { freshDb } = require('./helper');

const PASSWORD = 'correct horse 1';
const SECOND = 'battery staple 2';
const SETUP_CODE = 'a-long-setup-code-123';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Starts the app, and gives out small test browsers that keep cookies. With site: true the app believes it is
// online, so each browser also sends the headers that the host's proxy would add.
async function start(t, { site = false, setupCode = SETUP_CODE, db, ...options } = {}) {
  const clock = { ms: Date.now() };
  db ??= await freshDb();
  const store = await openStore(db, { now: () => new Date(clock.ms) });
  const server = createApp(store, { ...(site && { publicUrl: 'https://shop.example.com', setupCode }), ...options }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => { server.closeAllConnections(); server.close(); await store.close(); });
  const { port } = server.address();

  function browser(ip = '203.0.113.1') {
    const jar = new Map();
    const send = (method, url, body, { headers = {}, raw } = {}) => new Promise((resolve, reject) => {
      const req = http.request({
        port, host: '127.0.0.1', method, path: url,
        headers: {
          Host: site ? 'shop.example.com' : `localhost:${port}`,
          ...(site && { 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https' }),
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
          ...(jar.size && { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }),
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const set = res.headers['set-cookie'] ?? [];
          for (const line of set) {
            const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
            if (/Max-Age=0/.test(line)) jar.delete(name); else jar.set(name, value);
          }
          const buffer = Buffer.concat(chunks);
          const json = /json/.test(res.headers['content-type'] ?? '') ? JSON.parse(buffer) : null;
          resolve({ status: res.statusCode, headers: res.headers, set, buffer, json, error: json?.error });
        });
      });
      req.on('error', reject);
      req.end(raw ?? (body === undefined ? undefined : JSON.stringify(body)));
    });
    return {
      jar, send,
      get: (url, extra) => send('GET', url, undefined, extra),
      post: (url, body = {}, extra) => send('POST', url, body, extra),
      setup: (over) => send('POST', '/api/setup', { username: 'Owner', password: PASSWORD, code: SETUP_CODE, ...over }),
      login: (over, extra) => send('POST', '/api/login', { username: 'owner', password: PASSWORD, ...over }, extra),
      works: async () => (await send('GET', '/api/products')).status === 200,
    };
  }
  const codeNow = (secret) => totp(secret, Math.floor(clock.ms / 30000));
  async function enroll(b) {
    const { secret } = (await b.post('/api/two-step/start', { password: PASSWORD })).json;
    const { recoveryCodes } = (await b.post('/api/two-step/confirm', { code: codeNow(secret) })).json;
    clock.ms += 30 * 1000; // on to the next code
    return { secret, recoveryCodes };
  }
  return { clock, db, store, browser, codeNow, enroll };
}

test('every API call and download is locked until signed in', async (t) => {
  const b = (await start(t)).browser();
  const locked = [['GET', '/api/products'], ['POST', '/api/products'], ['PUT', '/api/products/1'], ['POST', '/api/products/1/archive'],
    ['POST', '/api/products/1/stock'], ['GET', '/api/products/1/movements'], ['GET', '/api/sales'], ['POST', '/api/sales'],
    ['POST', '/api/sales/1/void'], ['GET', '/api/orders'], ['POST', '/api/orders'], ['GET', '/api/orders/1'], ['PUT', '/api/orders/1'],
    ['POST', '/api/orders/1/status'], ['POST', '/api/orders/1/complete'], ['GET', '/api/settings'], ['PUT', '/api/settings'], ['POST', '/api/password'],
    ['POST', '/api/two-step/start'], ['POST', '/api/two-step/confirm'], ['POST', '/api/two-step/stop']];
  for (const token of [null, '', 'made-up']) {
    if (token !== null) b.jar.set('hatch_session', token);
    for (const [method, url] of locked) assert.equal((await b.send(method, url, method === 'GET' ? undefined : {})).status, 401, `${method} ${url}`);
    for (const url of ['/export/sales.csv', '/export/inventory.csv', '/export/backup.db']) {
      const res = await b.get(url);
      assert.deepEqual([res.status, res.headers.location], [302, '/']);
    }
  }
});

test('setup works once, then only the right password signs in', async (t) => {
  const { browser } = await start(t);
  const b = browser();
  assert.equal((await b.get('/api/session')).json.setupNeeded, true);
  for (const bad of [{ password: 'too short' }, { username: 'ab' }, { password: 'my owner password' }, { password: 'aaaaaaaaaaaaaa' }]) {
    assert.equal((await b.setup(bad)).status, 400, JSON.stringify(bad));
  }
  const results = await Promise.all([0, 1].map((i) => browser().setup({ username: `Owner${i}` })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await browser().setup({ username: 'Intruder' })).status, 409);
  const { username } = results.find((r) => r.status === 200).json;
  await b.login({ username: username.toUpperCase() });
  assert.ok(await b.works());
  const wrong = [await browser().login({ username, password: 'wrong password' }), await browser().login({ username: 'nobody' })];
  assert.deepEqual(wrong.map((r) => [r.status, r.error, r.set.length]), Array(2).fill([400, 'Wrong username or password.', 0]));
});

test('"Remember me" lasts 30 days; without it the cookie ends with the browser', async (t) => {
  const { clock, browser } = await start(t);
  const [kept, brief] = [browser(), browser()];
  await kept.setup();
  const session = (r) => r.set.find((c) => c.startsWith('hatch_session='));
  assert.match(session(await kept.login({ remember: true })), /HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  assert.match(session(await brief.login()), /HttpOnly; SameSite=Strict$/);
  clock.ms += 13 * HOUR;
  assert.deepEqual([await brief.works(), await kept.works()], [false, true]);
  clock.ms += 31 * DAY;
  assert.equal(await kept.works(), false);
});

test('using the app keeps a session going, but never past 90 days', async (t) => {
  const { clock, browser } = await start(t);
  const [kept, brief] = [browser(), browser()];
  await kept.setup();
  await kept.login({ remember: true });
  await brief.login();
  for (let i = 0; i < 4; i++) {
    clock.ms += 7 * HOUR;
    assert.ok(await brief.works());
  }
  for (let d = 0; d < 80; d += 16) {
    clock.ms += 16 * DAY;
    assert.ok(await kept.works(), `after ${d + 17} days`);
  }
  clock.ms += 10 * DAY;
  assert.equal(await kept.works(), false);
});

test('signing out ends that session on the server, not only in the browser', async (t) => {
  const { browser } = await start(t);
  const [a, b] = [browser(), browser()];
  await a.setup();
  await b.login({ remember: true });
  const before = new Map(a.jar);
  assert.match((await a.post('/api/logout')).set[0], /Max-Age=0/);
  for (const [k, v] of before) a.jar.set(k, v);
  assert.deepEqual([await a.works(), await b.works()], [false, true]);
});

test('changing the password needs the current one and signs out other devices', async (t) => {
  const { browser } = await start(t);
  const [here, other] = [browser(), browser()];
  await here.setup();
  await other.login({ remember: true });
  assert.equal((await here.post('/api/password', { current: 'wrong password', password: SECOND })).status, 400);
  assert.equal((await here.post('/api/password', { current: PASSWORD, password: 'short' })).status, 400);
  assert.ok(await other.works());
  assert.equal((await here.post('/api/password', { current: PASSWORD, password: SECOND })).status, 200);
  assert.deepEqual([await here.works(), await other.works()], [true, false]);
  assert.equal((await browser().login()).status, 400);
  assert.equal((await browser().login({ password: SECOND })).status, 200);
});

test('too many wrong passwords causes a wait, even when sent at once', async (t) => {
  const { clock, browser } = await start(t);
  await browser().setup();
  const codes = (await Promise.all(Array.from({ length: 8 }, () => browser().login({ password: 'wrong password' })))).map((r) => r.status);
  assert.deepEqual(codes.sort(), [400, 400, 400, 400, 400, 429, 429, 429]);
  assert.equal((await browser().login()).status, 429);
  clock.ms += 61 * 1000;
  assert.equal((await browser().login()).status, 200);
});

test('strangers cannot lock the owner out of a device they have used before', async (t) => {
  const { browser } = await start(t, { site: true });
  const owner = browser('203.0.113.5');
  await owner.setup();
  await owner.post('/api/logout');
  // Wrong passwords from the owner's own address, then from many others until the shared limit is reached.
  let blocked = 0;
  for (let i = 0; i < 64; i++) {
    const res = await browser(i < 6 ? '203.0.113.5' : `198.51.100.${i}`).login({ password: 'wrong password' });
    if (res.status === 429) blocked += 1;
  }
  assert.ok(blocked >= 2);
  assert.equal((await browser('192.0.2.77').login()).status, 429); // a new device has to wait
  assert.equal((await owner.login()).status, 200);
});

test('a made-up address in X-Forwarded-For does not reset the limit', async (t) => {
  const { browser } = await start(t, { site: true });
  await browser().setup();
  const codes = [];
  for (let i = 0; i < 8; i++) {
    const headers = { 'X-Forwarded-For': `10.9.8.${i}, 203.0.113.1` };
    codes.push((await browser().login({ password: 'wrong password' }, { headers })).status);
  }
  assert.equal(codes.filter((c) => c === 400).length, 5);
});

test('two-step sign-in: needs the password, then a code that works only once', async (t) => {
  const { clock, browser, codeNow, enroll } = await start(t, { site: true });
  const b = browser();
  await b.setup();
  assert.equal((await b.post('/api/two-step/start', { password: 'wrong password' })).status, 400);
  const started = (await b.post('/api/two-step/start', { password: PASSWORD })).json;
  assert.match(started.uri, /^otpauth:\/\/totp\/3DHatch:Owner\?secret=[A-Z2-7]{32}&issuer=3DHatch$/);
  assert.equal((await b.post('/api/two-step/confirm', { code: 'abcdef' })).status, 400);
  assert.equal((await b.get('/api/session')).json.twoStep, false); // not on until a code is confirmed
  const { secret } = await enroll(b);
  assert.ok(await b.works());

  const fresh = browser('192.0.2.9');
  const first = await fresh.login();
  assert.deepEqual([first.json, first.set], [{ needCode: true }, []]);
  assert.equal(await fresh.works(), false);
  const code = codeNow(secret);
  assert.equal((await fresh.login({ password: 'wrong password', code })).error, 'Wrong username or password.');
  const race = await Promise.all(['192.0.2.1', '192.0.2.2'].map((ip) => browser(ip).login({ code })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 400]);
  clock.ms += 5 * MINUTE;
  assert.equal((await fresh.login({ code })).status, 400);
  assert.equal((await fresh.login({ code: codeNow(secret) })).status, 200);
});

test('each recovery code works once, and turning two-step off needs the password', async (t) => {
  const { browser, enroll } = await start(t);
  const [b, other] = [browser(), browser()];
  await b.setup();
  await other.login();
  const { recoveryCodes } = await enroll(b);
  assert.deepEqual([await b.works(), await other.works()], [true, false]); // turning it on signs out other devices
  assert.equal(new Set(recoveryCodes).size, 8);
  assert.equal((await browser().login({ code: recoveryCodes[0].toLowerCase().replaceAll('-', ' ') })).status, 200);
  assert.equal((await browser().login({ code: recoveryCodes[0] })).status, 400);
  assert.equal((await browser().login({ code: recoveryCodes[1] })).status, 200);
  assert.equal((await b.post('/api/two-step/stop', { password: 'wrong password' })).status, 400);
  assert.equal((await b.post('/api/two-step/stop', { password: PASSWORD })).status, 200);
  assert.equal((await browser().login()).json.username, 'Owner');
});

test('phone codes cannot be guessed by trying many', async (t) => {
  const { clock, browser, enroll } = await start(t, { site: true });
  const b = browser();
  await b.setup();
  await enroll(b);
  const results = [];
  for (let i = 0; i < 14; i++) {
    results.push((await browser(`192.0.2.${i}`).login({ code: 'WRONG-CODE' })).status);
    clock.ms += 2 * MINUTE;
  }
  assert.deepEqual([results.filter((c) => c === 400).length, results.at(-1)], [10, 429]);
});

test('on a website: setup code, then two-step, before anything opens', async (t) => {
  const { browser, enroll, codeNow } = await start(t, { site: true });
  const b = browser();
  assert.deepEqual((await b.get('/api/session')).json, { username: null, twoStep: false, twoStepRequired: true, setupNeeded: true, setupCode: true });
  assert.equal((await b.setup({ code: 'guess' })).status, 400);
  assert.equal((await b.setup({ code: undefined })).status, 400);
  const made = await b.setup();
  assert.equal(made.status, 200);
  for (const cookie of made.set) assert.match(cookie, /^__Host-hatch_\w+=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Secure/);
  for (const url of ['/api/products', '/api/sales', '/api/settings', '/export/backup.db', '/export/sales.csv']) assert.equal((await b.get(url)).status, 403, url);
  const { secret } = await enroll(b);
  assert.ok(await b.works());
  assert.equal((await b.post('/api/two-step/stop', { password: PASSWORD })).status, 403);
  assert.equal((await browser().login({ code: codeNow(secret) })).status, 200);
  assert.match((await b.get('/')).headers['strict-transport-security'], /max-age=31536000/);
});

test('on a website: setup is refused without a strong SETUP_CODE', async (t) => {
  for (const setupCode of [undefined, '', 'short']) {
    const { browser } = await start(t, { site: true, setupCode: setupCode ?? '' });
    assert.equal((await browser().setup({ code: setupCode })).status, 403);
  }
});

test('on a website: only HTTPS, the right address, and its own pages', async (t) => {
  const { browser } = await start(t, { site: true });
  const b = browser();
  const plain = await b.get('/', { headers: { 'X-Forwarded-Proto': 'http' } });
  assert.deepEqual([plain.status, plain.headers.location], [308, 'https://shop.example.com']);
  assert.equal((await b.post('/api/login', {}, { headers: { 'X-Forwarded-Proto': 'http' } })).status, 403);
  assert.equal((await b.get('/', { headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await b.post('/api/login', {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await b.post('/api/login', {}, { headers: { Origin: 'https://shop.example.com' } })).status, 400);
});

test('without PUBLIC_URL the app refuses to be put behind a website', async (t) => {
  const b = (await start(t, { lan: true })).browser();
  for (const headers of [{ 'X-Forwarded-For': '1.2.3.4' }, { 'X-Forwarded-Proto': 'https' }, { Host: 'shop.example.com' }, { Host: '8.8.8.8' }]) {
    assert.equal((await b.get('/api/session', { headers })).status, 403, JSON.stringify(headers));
  }
  for (const Host of ['192.168.1.20:3333', '10.0.0.5:3333', '100.101.102.103:3333', 'my-mac.local:3333', 'localhost:3333']) {
    assert.equal((await b.get('/api/session', { headers: { Host } })).status, 200, Host);
  }
  const strict = (await start(t)).browser();
  assert.equal((await strict.get('/api/session', { headers: { Host: '192.168.1.20:3333' } })).status, 403);
  for (const bad of ['http://shop.example.com', 'shop.example.com', 'https://shop.example.com/app', 'nonsense']) assert.throws(() => readPublicUrl(bad), /https:\/\//);
  assert.equal(readPublicUrl('https://shop.example.com/'), 'https://shop.example.com');
});

test('other websites cannot post forms, and oversized or broken requests are refused', async (t) => {
  const b = (await start(t)).browser();
  await b.setup();
  for (const url of ['/api/login', '/api/logout', '/api/setup', '/api/password', '/api/two-step/stop']) {
    assert.equal((await b.post(url, {}, { headers: { 'Content-Type': 'text/plain' } })).status, 415, url);
  }
  assert.equal((await b.post('/api/products', {}, { headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await b.post('/api/products', {}, { raw: '{broken' })).status, 400);
  assert.equal((await b.post('/api/products', {}, { raw: `"${'x'.repeat(1_100_000)}"` })).status, 413);
  assert.ok(await b.works());
});

test('the database holds no plain passwords, tokens or recovery codes', async (t) => {
  const { db, browser, enroll } = await start(t);
  const b = browser();
  await b.setup();
  const { recoveryCodes } = await enroll(b);
  const tables = [];
  for (const table of ['users', 'sessions', 'devices', 'limits']) tables.push(await db.all(`SELECT * FROM ${table}`));
  const dump = JSON.stringify(tables);
  for (const secret of [PASSWORD, ...b.jar.values(), recoveryCodes[0], recoveryCodes[0].replaceAll('-', '')]) assert.ok(!dump.includes(secret));
});

test('backups hold every record, no login, and can be opened again', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '3dhatch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { store, browser } = await start(t);
  const b = browser();
  await b.setup();
  const p = (await b.post('/api/products', { name: 'Dragon', sku: 'D', category: '', unit: 'pcs', for_sale: true, cost: 100, price: 900, low_stock: 1, stock: 5 })).json;
  await b.post('/api/sales', { items: [{ product_id: p.id, qty: 2 }], payment: 'Cash', customer: 'Ana' });
  await b.post('/api/orders', { customer: 'Ben', items: [{ product_id: p.id, qty: 1, price: 900 }, { name: 'Trophy', qty: 1, price: 500 }] });
  const file = path.join(dir, 'copy.db');
  fs.writeFileSync(file, (await b.get('/export/backup.db')).buffer);
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('users', 'sessions', 'devices')").get().n, 0);
  raw.close();
  const restored = await openStore(openFile(file));
  const plain = (rows) => JSON.parse(JSON.stringify(rows));
  assert.deepEqual(plain(await restored.products()), plain(await store.products()));
  assert.deepEqual(plain(await restored.sales()), plain(await store.sales()));
  assert.deepEqual(plain(await restored.movements(p.id)), plain(await store.movements(p.id)));
  assert.deepEqual(plain(await restored.order(1)), plain(await store.order(1)));
  assert.equal(await restored.auth.setupNeeded(), true);
  assert.equal((await restored.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash' })).id, 2);
  await restored.close();

  const daily = path.join(dir, 'daily');
  for (let d = 1; d <= 16; d++) await dailyBackup(store, daily, `2026-12-${String(d).padStart(2, '0')}`);
  await dailyBackup(store, daily, '2026-12-16');
  const copies = fs.readdirSync(daily).sort();
  assert.deepEqual([copies.length, copies[0], copies.at(-1)], [14, 'auto-2026-12-03.db', 'auto-2026-12-16.db']);
});

test('a database from before two-step sign-in still works, and stays signed in', async (t) => {
  const db = openFile(':memory:');
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync('old pass', salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 2 ** 27 });
  await db.script(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, remember INTEGER NOT NULL, expires INTEGER NOT NULL);`);
  await db.run('INSERT INTO users VALUES (1, ?, ?, ?)', 'owner', ['scrypt', 2 ** 15, 8, 3, salt.toString('base64'), key.toString('base64')].join('$'), 'then');
  await db.run('INSERT INTO sessions VALUES (?, 1, 1, ?)', crypto.createHash('sha256').update('old-token').digest('hex'), Date.now() + 20 * DAY);
  const { browser } = await start(t, { db });
  const b = browser();
  b.jar.set('hatch_session', 'old-token');
  assert.ok(await b.works());
  assert.equal((await browser().login({ password: 'old pass' })).status, 200);
});
