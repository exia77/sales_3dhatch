'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppError } = require('./errors');
const { openStore, localDay } = require('./store');

const PUBLIC = path.join(__dirname, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/mark.png': ['mark.png', 'image/png'],
};

function readJson(req) {
  // Requiring JSON stops other websites from submitting forms to this app.
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    throw new AppError(415, 'Expected JSON.');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 1_000_000) chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > 1_000_000) return reject(new AppError(413, 'That request is too large.'));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object') throw new Error();
        resolve(body);
      } catch {
        reject(new AppError(400, 'Invalid JSON.'));
      }
    });
  });
}

function toCsv(rows) {
  const cell = (value) => {
    let s = value == null ? '' : String(value);
    // Text starting with these characters would run as a formula in Excel or Sheets.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

const amount = (cents) => cents / 100;

const COOKIE = 'hatch_session';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function readToken(req) {
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (pair.slice(0, at).trim() === COOKIE) return pair.slice(at + 1).trim();
  }
  return '';
}

function createApp(store, { localOnly = true } = {}) {
  const { auth } = store;

  // Without "Remember me" the cookie has no end date, so the browser drops it when it closes.
  function setCookie(res, token, remember) {
    const age = !token ? '; Max-Age=0' : remember ? `; Max-Age=${auth.rememberSeconds}` : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${age}`);
  }

  function sendJson(res, data) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  // The only API calls that work without being signed in. Returns true if it handled the request.
  async function handleSignIn(req, res, pathname, token) {
    const action = `${req.method} ${pathname}`;
    if (action === 'GET /api/session') {
      const session = auth.session(token);
      if (session?.renewed) setCookie(res, token, session.remember);
      sendJson(res, { username: session?.username ?? null, setupNeeded: auth.setupNeeded() });
      return true;
    }
    if (!['POST /api/setup', 'POST /api/login', 'POST /api/logout'].includes(action)) return false;
    const body = await readJson(req);
    if (pathname === '/api/logout') {
      auth.logout(token);
      setCookie(res, '');
      sendJson(res, {});
      return true;
    }
    if (pathname === '/api/setup' && !LOOPBACK.has(req.socket.remoteAddress)) {
      throw new AppError(403, 'Create the login on the computer that runs 3DHatch first.');
    }
    const started = pathname === '/api/setup' ? await auth.setup(body) : await auth.login(body, req.socket.remoteAddress);
    auth.logout(token); // replace any earlier sign-in from this browser
    setCookie(res, started.token, started.remember);
    sendJson(res, { username: started.username });
    return true;
  }

  const routes = [
    ['GET', /^\/api\/products$/, () => store.products()],
    ['POST', /^\/api\/products$/, (_, body) => store.createProduct(body)],
    ['PUT', /^\/api\/products\/(\d+)$/, ([id], body) => store.updateProduct(id, body)],
    ['POST', /^\/api\/products\/(\d+)\/archive$/, ([id], body) => store.setArchived(id, Boolean(body.archived))],
    ['POST', /^\/api\/products\/(\d+)\/stock$/, ([id], body) => store.changeStock(id, body)],
    ['GET', /^\/api\/products\/(\d+)\/movements$/, ([id]) => store.movements(id)],
    ['GET', /^\/api\/sales$/, (_, __, query) => store.sales(query)],
    ['POST', /^\/api\/sales$/, (_, body) => store.createSale(body)],
    ['POST', /^\/api\/sales\/(\d+)\/void$/, ([id]) => store.voidSale(id)],
    ['GET', /^\/api\/settings$/, () => store.settings()],
    ['PUT', /^\/api\/settings$/, (_, body) => store.saveSettings(body)],
  ];

  function download(res, name, type, body) {
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (localOnly && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) {
      throw new AppError(403, 'Open this app at http://localhost.');
    }

    if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'Content-Type': type });
      res.end(fs.readFileSync(path.join(PUBLIC, file)));
      return;
    }

    const token = readToken(req);
    if (await handleSignIn(req, res, url.pathname, token)) return;

    // Everything below this point needs a signed-in user.
    const session = auth.session(token);
    if (!session) {
      if (url.pathname.startsWith('/export/')) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
      }
      throw new AppError(401, 'Please sign in to continue.');
    }
    if (session.renewed) setCookie(res, token, session.remember);
    if (req.method === 'POST' && url.pathname === '/api/password') {
      await auth.changePassword(session, token, await readJson(req), req.socket.remoteAddress);
      return sendJson(res, {});
    }

    const query = Object.fromEntries(url.searchParams);
    if (req.method === 'GET' && url.pathname === '/export/sales.csv') {
      const rows = store.sales(query).flatMap((s) => s.items.map((i, n) => [
        s.id, s.day, new Date(s.created_at).toTimeString().slice(0, 5), s.voided_at ? 'Voided' : 'Completed',
        s.customer, s.payment, i.name, i.qty, amount(i.price), amount(i.qty * i.price),
        // Sale-level amounts go on the first line only, so adding up a column stays correct.
        n ? '' : amount(s.discount), n ? '' : amount(s.total), n ? '' : amount(s.total - s.cost), n ? '' : s.note,
      ]));
      return download(res, `3dhatch-sales-${localDay()}.csv`, 'text/csv; charset=utf-8', toCsv([
        ['Sale no.', 'Date', 'Time', 'Status', 'Customer', 'Payment', 'Item', 'Qty', 'Unit price', 'Line total',
          'Discount', 'Sale total', 'Profit', 'Note'], ...rows]));
    }
    if (req.method === 'GET' && url.pathname === '/export/inventory.csv') {
      const rows = store.products().filter((p) => !p.archived).map((p) => [
        p.name, p.sku, p.category, p.for_sale ? 'Product' : 'Supply', p.stock, p.unit, p.low_stock,
        amount(p.cost), p.for_sale ? amount(p.price) : '', amount(p.stock * p.cost)]);
      return download(res, `3dhatch-inventory-${localDay()}.csv`, 'text/csv; charset=utf-8', toCsv([
        ['Item', 'SKU', 'Category', 'Type', 'Stock', 'Unit', 'Low-stock level', 'Unit cost', 'Price', 'Stock value'],
        ...rows]));
    }
    if (req.method === 'GET' && url.pathname === '/export/backup.db') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), '3dhatch-'));
      try {
        const file = path.join(dir, 'backup.db');
        store.backupTo(file);
        return download(res, `3dhatch-backup-${localDay()}.db`, 'application/octet-stream', fs.readFileSync(file));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    for (const [method, pattern, action] of routes) {
      const match = method === req.method && url.pathname.match(pattern);
      if (!match) continue;
      const body = method === 'GET' ? null : await readJson(req);
      const result = action(match.slice(1).map(Number), body, query);
      return sendJson(res, result);
    }
    throw new AppError(404, 'Not found.');
  }

  return http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    handle(req, res).catch((err) => {
      if (!(err instanceof AppError)) console.error(err);
      if (res.headersSent) return res.end();
      res.writeHead(err.status ?? 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof AppError ? err.message : 'Something went wrong. Please try again.' }));
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT ?? 3333);
  const host = process.env.HOST ?? '127.0.0.1';
  const dataDir = process.env.DATA_DIR ?? path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = openStore(path.join(dataDir, '3dhatch.db'));
  const server = createApp(store, { localOnly: host === '127.0.0.1' || host === 'localhost' });
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(`Port ${port} is already in use. 3DHatch may already be running: http://localhost:${port}`);
    process.exit(1);
  });
  server.listen(port, host, () => console.log(`3DHatch is running at http://localhost:${port}  (press Ctrl+C to stop)`));
  const stop = () => { server.closeAllConnections(); server.close(() => { store.close(); process.exit(0); }); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createApp };
