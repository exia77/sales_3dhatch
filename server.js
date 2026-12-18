'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppError } = require('./errors');
const { dailyBackup } = require('./backups');
const { openFile, openTurso } = require('./db');
const { qrCode } = require('./qr');
const { openStore, localDay, localTime } = require('./store');
const { messengerFromEnv } = require('./messenger');
const { formsFromEnv } = require('./forms');

const PUBLIC = path.join(__dirname, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/pricing.js': ['pricing.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/mark.png': ['mark.png', 'image/png'],
};

// The exact bytes sent, which Messenger's signature covers.
function readRaw(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        reject(new AppError(413, 'That request is too large.'));
      } else chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function readJson(req) {
  // Requiring JSON stops other websites from submitting forms to this app.
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) {
    throw new AppError(415, 'Expected JSON.');
  }
  if (req.readableEnded) return req.body && typeof req.body === 'object' ? req.body : {}; // the host already read it
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        req.pause();
        reject(new AppError(413, 'That request is too large.'));
      } else chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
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

const MIN_SETUP_CODE = 16;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip'];
const LOCAL_NAME = /^(localhost|127\.0\.0\.1|\[::1\])$/;
// Home and office network addresses, plus private networks such as Tailscale.
const PRIVATE_NAME = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[a-z0-9-]+\.local)$/i;

function readCookies(req) {
  const cookies = new Map();
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return cookies;
}

// The app runs in one of three ways, and refuses requests that do not fit:
//   this computer only (default), the local network (lan), or the internet (publicUrl, HTTPS required).
// messenger: the Facebook Messenger connection, or null. forms: the Google Form connection, or null.
// background: keeps work going after the response is sent.
function createHandler(store, {
  lan = false, publicUrl = null, setupCode = '', proxyHops = 1, log = () => {},
  messenger = null, forms = null, background = (work) => work.catch((err) => console.error(err)),
} = {}) {
  const { auth } = store;
  const site = publicUrl && new URL(publicUrl);
  // The __Host- prefix makes browsers accept these cookies only over HTTPS and only from this exact site.
  const prefix = site ? '__Host-' : '';
  const SESSION = `${prefix}hatch_session`;
  const DEVICE = `${prefix}hatch_device`;

  // Without an age, the browser drops the cookie when it closes.
  function setCookie(res, name, value, age) {
    const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
    if (site) parts.push('Secure');
    if (age !== undefined) parts.push(`Max-Age=${age}`);
    res.appendHeader('Set-Cookie', parts.join('; '));
  }
  const setSession = (res, token, remember) => setCookie(res, SESSION, token, remember ? auth.rememberSeconds : undefined);

  function sendJson(res, data) {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  // Checks how the request arrived. Returns true if it was answered with a redirect to HTTPS.
  function checkArrival(req, res) {
    const host = req.headers.host ?? '';
    const name = host.replace(/:\d+$/, '');
    if (site) {
      if (host.toLowerCase() !== site.host) throw new AppError(403, 'Wrong address for this app.');
      const proto = (req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
      if (proto !== 'https') {
        if (proto !== 'http' || req.method !== 'GET') throw new AppError(403, 'This app only works over HTTPS.');
        res.writeHead(308, { Location: site.origin });
        res.end();
        return true;
      }
    } else {
      // Being passed on by another server means the app may be reachable from the internet without HTTPS.
      if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) throw new AppError(403, 'Set PUBLIC_URL before putting this app on a website. See DEPLOY.md.');
      if (!LOCAL_NAME.test(name) && !(lan && PRIVATE_NAME.test(name))) throw new AppError(403, 'Open this app at http://localhost.');
    }
    if (req.method !== 'GET') {
      const { origin } = req.headers;
      if (origin !== undefined && origin !== (site ? site.origin : `http://${host}`)) throw new AppError(403, 'That request came from another website.');
    }
    return false;
  }

  // Each proxy adds the address it saw to the end of the list, so earlier entries could be made up.
  function clientAddress(req) {
    const seen = (req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return (site && seen.at(-proxyHops)) || req.socket.remoteAddress;
  }

  const status = async (user) => ({
    username: user?.username ?? null,
    twoStep: Boolean(user?.twoStep),
    twoStepRequired: Boolean(site),
    setupNeeded: !user && await auth.setupNeeded(),
    setupCode: Boolean(site),
  });

  // The only API calls that work without being signed in. Returns true if it handled the request.
  async function handleSignIn(req, res, pathname, token, client) {
    const action = `${req.method} ${pathname}`;
    if (action === 'GET /api/session') {
      const session = await auth.session(token);
      if (session?.renewed) setSession(res, token, session.remember);
      sendJson(res, await status(session));
      return true;
    }
    if (!['POST /api/setup', 'POST /api/login', 'POST /api/logout'].includes(action)) return false;
    const body = await readJson(req);
    if (pathname === '/api/logout') {
      await auth.logout(token);
      setCookie(res, SESSION, '', 0);
      sendJson(res, {});
      return true;
    }
    let started;
    if (pathname === '/api/setup') {
      if (!site && !LOOPBACK.has(req.socket.remoteAddress)) throw new AppError(403, 'Create the login on the computer that runs 3DHatch first.');
      if (site && setupCode.length < MIN_SETUP_CODE) {
        throw new AppError(403, `Add a SETUP_CODE of at least ${MIN_SETUP_CODE} characters to the app's settings on your host first. See DEPLOY.md.`);
      }
      started = await auth.setup(body, client, { setupCode: site ? setupCode : null });
      log(`Login created from ${client.ip}`);
    } else {
      try {
        started = await auth.login(body, client);
      } catch (err) {
        if (err instanceof AppError) log(`Sign-in refused from ${client.ip}: ${err.message}`);
        throw err;
      }
      if (started.needCode) {
        sendJson(res, { needCode: true });
        return true;
      }
      log(`Signed in from ${client.ip}`);
    }
    await auth.logout(token); // replace any earlier sign-in from this browser
    setSession(res, started.token, started.remember);
    if (started.device) setCookie(res, DEVICE, started.device, auth.deviceSeconds);
    sendJson(res, await status(started));
    return true;
  }

  // Changes to the login itself. Each one asks for the password or a code again.
  const accountActions = {
    '/api/password': async (session, token, body, client) => { await auth.changePassword(session, token, body, client); log(`Password changed from ${client.ip}`); return {}; },
    '/api/two-step/start': async (session, token, body) => { const { secret, uri } = await auth.startTwoStep(session, body); return { secret, uri, qr: qrCode(uri) }; },
    '/api/two-step/confirm': async (session, token, body, client) => { const result = await auth.confirmTwoStep(session, token, body, client); log(`Two-step sign-in turned on from ${client.ip}`); return result; },
    '/api/two-step/stop': async (session, token, body, client) => {
      if (site) throw new AppError(403, 'Two-step sign-in must stay on while the app is on the internet.');
      await auth.stopTwoStep(session, body);
      log(`Two-step sign-in turned off from ${client.ip}`);
      return {};
    },
  };

  const connected = { messengerConnected: Boolean(messenger), formsConnected: Boolean(forms) };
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
    ['GET', /^\/api\/orders$/, (_, __, query) => store.orders(query)],
    ['POST', /^\/api\/orders$/, (_, body) => store.createOrder(body)],
    ['GET', /^\/api\/orders\/(\d+)$/, ([id]) => store.order(id)],
    ['PUT', /^\/api\/orders\/(\d+)$/, ([id], body) => store.updateOrder(id, body)],
    ['POST', /^\/api\/orders\/(\d+)\/status$/, ([id], body) => store.setOrderStatus(id, body)],
    ['POST', /^\/api\/orders\/(\d+)\/complete$/, ([id], body) => store.completeOrder(id, body)],
    ['GET', /^\/api\/requests$/, () => store.requests()],
    ['POST', /^\/api\/requests\/(\d+)\/approve$/, ([id], body) => store.approveRequest(id, body)],
    ['POST', /^\/api\/requests\/(\d+)\/reject$/, ([id], body) => store.rejectRequest(id, body)],
    ['GET', /^\/api\/settings$/, async () => ({ ...await store.settings(), ...connected })],
    ['PUT', /^\/api\/settings$/, async (_, body) => ({ ...await store.saveSettings(body), ...connected })],
  ];

  function download(res, name, type, body) {
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  async function handle(req, res) {
    // Lets a hosting service check that the app is up. It reveals nothing else.
    if (req.method === 'GET' && req.url === '/healthz') return res.end('ok');
    if (checkArrival(req, res)) return;
    if (!URL.canParse(req.url, 'http://localhost')) throw new AppError(400, 'Bad address.');
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, { 'Content-Type': type });
      res.end(fs.readFileSync(path.join(PUBLIC, file)));
      return;
    }

    // Facebook Messenger calls this address. It proves itself with a signature, not a sign-in.
    if (url.pathname === '/messenger/webhook') {
      if (!messenger) throw new AppError(404, 'Not found.');
      if (req.method === 'GET') {
        const challenge = messenger.verify(url.searchParams);
        if (!challenge) throw new AppError(403, 'Wrong verify token.');
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        return res.end(challenge);
      }
      if (req.method !== 'POST') throw new AppError(405, 'Not allowed.');
      const raw = await readRaw(req);
      if (!messenger.validSignature(raw, req.headers['x-hub-signature-256'])) {
        log(`Messenger: refused a delivery with a wrong signature from ${clientAddress(req)}`);
        throw new AppError(403, 'Wrong signature.');
      }
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'Expected JSON.'); }
      // Messenger wants an answer within seconds. Orders are made after this.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EVENT_RECEIVED');
      background(messenger.receive(body));
      return;
    }

    // The Google Form's script calls these. It proves itself with FORMS_SECRET, not a sign-in.
    if (url.pathname.startsWith('/forms/')) {
      if (!forms) throw new AppError(404, 'Not found.');
      if (!forms.allowed(req.headers.authorization)) {
        log(`Google Form: refused a call with a wrong key from ${clientAddress(req)}`);
        throw new AppError(401, 'Wrong key. Copy FORMS_SECRET into the script again.');
      }
      const action = `${req.method} ${url.pathname}`;
      if (action === 'POST /forms/requests') return sendJson(res, await forms.receive(await readJson(req)));
      if (action === 'GET /forms/mail') return sendJson(res, await forms.mail());
      if (action === 'POST /forms/mail/sent') return sendJson(res, await forms.sent(await readJson(req)));
      throw new AppError(404, 'Not found.');
    }

    const cookies = readCookies(req);
    const token = cookies.get(SESSION);
    const client = { ip: clientAddress(req), device: cookies.get(DEVICE) };
    if (await handleSignIn(req, res, url.pathname, token, client)) return;

    // Everything below this point needs a signed-in user.
    const session = await auth.session(token);
    if (!session) {
      if (url.pathname.startsWith('/export/')) {
        res.writeHead(302, { Location: '/' });
        res.end();
        return;
      }
      throw new AppError(401, 'Please sign in to continue.');
    }
    if (session.renewed) setSession(res, token, session.remember);
    if (req.method === 'POST' && Object.hasOwn(accountActions, url.pathname)) {
      return sendJson(res, await accountActions[url.pathname](session, token, await readJson(req), client));
    }
    if (site && !session.twoStep) throw new AppError(403, 'Turn on two-step sign-in first.');

    const query = Object.fromEntries(url.searchParams);
    if (req.method === 'GET' && url.pathname === '/export/sales.csv') {
      const rows = (await store.sales(query)).flatMap((s) => s.items.map((i, n) => [
        s.id, s.day, localTime(new Date(s.created_at)), s.voided_at ? 'Voided' : 'Completed',
        s.customer, s.payment, i.name, i.qty, amount(i.price), amount(i.qty * i.price),
        // Sale-level amounts go on the first line only, so adding up a column stays correct.
        n ? '' : amount(s.discount), n ? '' : amount(s.total), n ? '' : amount(s.total - s.cost), n ? '' : s.note,
      ]));
      return download(res, `3dhatch-sales-${localDay()}.csv`, 'text/csv; charset=utf-8', toCsv([
        ['Sale no.', 'Date', 'Time', 'Status', 'Customer', 'Payment', 'Item', 'Qty', 'Unit price', 'Line total',
          'Discount', 'Sale total', 'Profit', 'Note'], ...rows]));
    }
    if (req.method === 'GET' && url.pathname === '/export/inventory.csv') {
      const rows = (await store.products()).filter((p) => !p.archived).map((p) => [
        p.name, p.color, p.sku, p.category, p.for_sale ? 'Product' : 'Supply', p.stock, p.unit, p.low_stock,
        amount(p.cost), p.for_sale ? amount(p.price) : '', p.bulk_prices.map((t) => `${t.min}+ ${amount(t.price)}`).join('; '),
        amount(p.stock * p.cost)]);
      return download(res, `3dhatch-inventory-${localDay()}.csv`, 'text/csv; charset=utf-8', toCsv([
        ['Item', 'Color', 'SKU', 'Category', 'Type', 'Stock', 'Unit', 'Low-stock level', 'Unit cost', 'Price', 'Bulk prices', 'Stock value'],
        ...rows]));
    }
    if (req.method === 'GET' && url.pathname === '/export/backup.db') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), '3dhatch-'));
      try {
        const file = path.join(dir, 'backup.db');
        await store.backupTo(file);
        return download(res, `3dhatch-backup-${localDay()}.db`, 'application/octet-stream', fs.readFileSync(file));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    for (const [method, pattern, action] of routes) {
      const match = method === req.method && url.pathname.match(pattern);
      if (!match) continue;
      const body = method === 'GET' ? null : await readJson(req);
      const result = await action(match.slice(1).map(Number), body, query);
      return sendJson(res, result);
    }
    throw new AppError(404, 'Not found.');
  }

  return (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (site) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    return handle(req, res).catch((err) => {
      if (!(err instanceof AppError)) console.error(err);
      if (res.headersSent) return res.end();
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      if (err.status === 413) headers.Connection = 'close';
      res.writeHead(err instanceof AppError ? err.status : 500, headers);
      res.end(JSON.stringify({ error: err instanceof AppError ? err.message : 'Something went wrong. Please try again.' }));
    });
  };
}

const createApp = (store, options) => http.createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, createHandler(store, options));

// Reads PUBLIC_URL, and stops the app from starting with an unsafe one.
function readPublicUrl(value) {
  if (!value) return null;
  const url = URL.canParse(value) && new URL(value);
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.username) {
    throw new Error('PUBLIC_URL must be the full address of your site and start with https://, for example https://shop.example.com');
  }
  return url.origin;
}

async function main() {
  process.umask(0o077); // files the app creates can only be read by the account that runs it
  const { env } = process;
  const port = Number(env.PORT ?? 3333);
  const publicUrl = readPublicUrl(env.PUBLIC_URL);
  const host = env.HOST ?? (publicUrl ? '0.0.0.0' : '127.0.0.1');
  const lan = !publicUrl && host !== '127.0.0.1' && host !== 'localhost';
  const proxyHops = Number(env.PROXY_HOPS ?? 1);
  if (!Number.isInteger(proxyHops) || proxyHops < 1) throw new Error('PROXY_HOPS must be a whole number of at least 1.');

  const dataDir = env.DATA_DIR ?? path.join(__dirname, 'data');
  const online = Boolean(env.TURSO_DATABASE_URL);
  if (!online) fs.mkdirSync(dataDir, { recursive: true });
  const store = await openStore(online ? openTurso(env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN) : openFile(path.join(dataDir, '3dhatch.db')));

  const log = publicUrl ? (message) => console.log(`${new Date().toISOString()} ${message}`) : () => {};
  const messenger = publicUrl ? messengerFromEnv(store, env, console.log) : null;
  const forms = publicUrl ? formsFromEnv(store, env, console.log) : null;
  const server = createApp(store, { lan, publicUrl, setupCode: env.SETUP_CODE, proxyHops, log, messenger, forms });
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(`Port ${port} is already in use. 3DHatch may already be running: http://localhost:${port}`);
    process.exit(1);
  });

  const backup = () => dailyBackup(store, path.join(dataDir, 'backups')).catch((err) => console.error('Automatic backup failed:', err.message));
  server.listen(port, host, () => {
    console.log(`3DHatch is running at ${publicUrl ?? `http://localhost:${port}`}  (press Ctrl+C to stop)`);
    if (lan) console.log('Other devices on this network can open it too. The connection is not encrypted, so only use a network you trust.');
    if (!online) backup();
  });
  if (!online) setInterval(backup, 60 * 60 * 1000).unref();
  const stop = () => { server.closeAllConnections(); server.close(async () => { await store.close(); process.exit(0); }); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (require.main === module) main().catch((err) => { console.error(err.message); process.exit(1); });

module.exports = { createApp, createHandler, readPublicUrl };
