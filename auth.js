'use strict';
// Sign-in: one owner account, scrypt password hashes, two-step codes, and sessions kept in the database.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { AppError } = require('./errors');

const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 3 };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REMEMBER_MS = 30 * DAY; // "Remember me" ticked
const SHORT_MS = 12 * HOUR; // not ticked: also ends when the browser closes
const MAX_SESSION_MS = 90 * DAY; // even a session in daily use ends after this
const DEVICE_MS = 365 * DAY;
const ENROLL_MS = 10 * MINUTE;
const MIN_PASSWORD = 12;

/* ---------- Passwords ---------- */

// Each check uses a lot of memory on purpose, so only a few run at once.
// Without this, a flood of sign-in attempts could use up the whole server.
let running = 0;
const waiting = [];
async function derive(password, salt, { N, r, p }) {
  if (running >= 2) {
    if (waiting.length >= 20) throw new AppError(503, 'The app is busy. Try again in a moment.');
    await new Promise((resolve) => waiting.push(resolve));
  } else running += 1;
  try {
    return await scrypt(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r });
  } finally {
    const next = waiting.shift();
    if (next) next(); else running -= 1;
  }
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function checkPassword(password, stored) {
  if (typeof password !== 'string' || password.length > 200) return false;
  const [, N, r, p, salt, key] = stored.split('$');
  const actual = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, Buffer.from(key, 'base64'));
}

function newPassword(value, username) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD) throw new AppError(400, `Use a password with at least ${MIN_PASSWORD} characters.`);
  if (value.length > 200) throw new AppError(400, 'That password is too long (max 200 characters).');
  if (value.toLowerCase().includes(username.toLowerCase())) throw new AppError(400, 'Your password must not contain your username.');
  if (new Set(value).size < 5) throw new AppError(400, 'That password is too easy to guess. Use more different characters.');
  return value;
}

/* ---------- Two-step codes (RFC 6238) ---------- */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const toBase32 = (bytes) => [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('').match(/.{5}/g).map((b) => BASE32[parseInt(b, 2)]).join('');
const fromBase32 = (s) => Buffer.from([...s].map((c) => BASE32.indexOf(c).toString(2).padStart(5, '0')).join('').match(/.{8}/g).map((b) => parseInt(b, 2)));

function totp(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

// Allows for a phone clock up to 30 seconds out. A code that was already used is refused.
function matchingStep(secret, code, ms, lastStep) {
  const step = Math.floor(ms / 30000);
  return [step, step - 1, step + 1].find((s) => s > lastStep && sameText(totp(secret, s), code)) ?? null;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sameText = (a, b) => crypto.timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
const randomCode = () => toBase32(crypto.randomBytes(10)).match(/.{4}/g).join('-'); // 80 bits
const tidyCode = (value) => (typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40) : '');

/* ---------- Accounts and sessions ---------- */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remember INTEGER NOT NULL,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
`;

// Everything is kept in the database, not in memory, because an online host may run several copies of the app.
async function createAuth(db, { now = () => new Date() } = {}) {
  await db.script(SCHEMA);
  const time = () => now().getTime();

  // Databases made by earlier versions do not have these columns yet.
  async function addColumns(table, columns) {
    const have = new Set((await db.all(`SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name));
    const missing = Object.entries(columns).filter(([name]) => !have.has(name));
    for (const [name, type] of missing) {
      await db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).catch((err) => {
        if (!/duplicate column/i.test(err.message)) throw err; // another copy of the app added it first
      });
    }
    return missing.length > 0;
  }
  await addColumns('users', {
    totp: 'TEXT', totp_step: 'INTEGER NOT NULL DEFAULT 0', recovery: "TEXT NOT NULL DEFAULT '[]'",
    pending: 'TEXT', pending_expires: 'INTEGER NOT NULL DEFAULT 0',
  });
  if (await addColumns('sessions', { created: 'INTEGER NOT NULL DEFAULT 0' })) {
    await db.run('UPDATE sessions SET created = ? WHERE created = 0', time());
  }

  const lifetime = (remember) => (remember ? REMEMBER_MS : SHORT_MS);
  const setupNeeded = async () => !await db.get('SELECT 1 AS found FROM users');

  /* Limits on guessing. Each try is counted before it is checked, so sending many at once gains nothing. */
  async function countTry(key, max, ms) {
    const t = time();
    const { count, expires } = await db.get(
      `INSERT INTO limits (key, count, expires) VALUES (?, 1, ?)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN expires <= ? THEN 1 ELSE count + 1 END,
         expires = CASE WHEN expires <= ? THEN excluded.expires ELSE expires END
       RETURNING count, expires`, key, t + ms, t, t);
    if (count > max) {
      const seconds = Math.ceil((expires - t) / 1000);
      throw new AppError(429, `Too many wrong tries. Try again in ${seconds <= 90 ? `${seconds} seconds` : `${Math.ceil(seconds / 60)} minutes`}.`);
    }
  }
  const clearTries = (key) => db.run('DELETE FROM limits WHERE key = ? OR expires <= ?', key, time());

  // A browser that has signed in before gets its own allowance.
  // Strangers guessing passwords can therefore never lock the owner out of their own devices.
  const knownDevice = async (token) =>
    Boolean(token && await db.get('SELECT 1 AS found FROM devices WHERE token = ? AND expires > ?', sha256(token), time()));
  async function countSignIn(client) {
    if (await knownDevice(client.device)) {
      const key = `device:${sha256(client.device)}`;
      await countTry(key, 5, MINUTE);
      return { codeKey: `code:${key}`, clear: () => clearTries(key) };
    }
    const key = `ip:${client.ip}`;
    await countTry(key, 5, MINUTE);
    await countTry('strangers', 60, HOUR); // all unknown browsers together, for attacks from many addresses
    return {
      codeKey: 'code:strangers',
      clear: async () => { await clearTries(key); await db.run("UPDATE limits SET count = count - 1 WHERE key = 'strangers'"); },
    };
  }

  async function startSession(user, remember, client) {
    const t = time();
    const token = crypto.randomBytes(32).toString('base64url');
    await db.run('DELETE FROM sessions WHERE expires <= ?', t);
    await db.run('DELETE FROM devices WHERE expires <= ?', t);
    // Only a hash of each token is stored, so a copy of the database cannot be used to sign in.
    await db.run('INSERT INTO sessions (token, user_id, remember, expires, created) VALUES (?, ?, ?, ?, ?)',
      sha256(token), user.id, remember ? 1 : 0, t + lifetime(remember), t);
    let device = null;
    if (!await knownDevice(client.device)) {
      device = crypto.randomBytes(32).toString('base64url');
      await db.run('INSERT INTO devices (token, user_id, expires) VALUES (?, ?, ?)', sha256(device), user.id, t + DEVICE_MS);
    }
    return { token, device, remember: Boolean(remember), username: user.username, twoStep: Boolean(user.totp) };
  }

  // Accepts a code from the phone app or an unused recovery code. Each update only succeeds
  // if nothing else used the code first, so one code can never sign in twice.
  async function useCode(user, value) {
    const code = tidyCode(value);
    if (/^\d{6}$/.test(code)) {
      const step = matchingStep(user.totp, code, time(), user.totp_step);
      if (step === null) return false;
      return (await db.run('UPDATE users SET totp_step = ? WHERE id = ? AND totp_step < ?', step, user.id, step)).changes === 1;
    }
    const left = JSON.parse(user.recovery).filter((hash) => hash !== sha256(code));
    const { changes } = await db.run('UPDATE users SET recovery = ? WHERE id = ? AND recovery = ? AND recovery <> ?',
      JSON.stringify(left), user.id, user.recovery, JSON.stringify(left));
    return changes === 1;
  }

  // Asks for the password again before a security setting changes, in case someone finds the app left open.
  async function confirmPassword(session, password) {
    const key = `confirm:${session.id}`;
    await countTry(key, 5, MINUTE);
    const user = await db.get('SELECT * FROM users WHERE id = ?', session.id);
    if (!user || !await checkPassword(password, user.password)) throw new AppError(400, 'Your current password is wrong.');
    await clearTries(key);
    return user;
  }

  async function signOutOthers(userId, token, device) {
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', userId, sha256(token));
    await db.run('DELETE FROM devices WHERE user_id = ? AND token <> ?', userId, sha256(device ?? ''));
  }

  let decoy;

  return {
    setupNeeded,
    rememberSeconds: REMEMBER_MS / 1000,
    deviceSeconds: DEVICE_MS / 1000,

    // setupCode: on the internet, creating the login needs the code the owner chose when putting the app online.
    async setup({ username, password, remember, code }, client, { setupCode = null } = {}) {
      if (!await setupNeeded()) throw new AppError(409, 'A login has already been created. Sign in instead.');
      if (setupCode !== null) {
        await countTry('setup', 10, HOUR);
        if (typeof code !== 'string' || !sameText(code.trim(), setupCode)) throw new AppError(400, 'That setup code is wrong.');
      }
      const name = typeof username === 'string' ? username.trim() : '';
      if (name.length < 3 || name.length > 40) throw new AppError(400, 'Use a username with 3 to 40 characters.');
      const hash = await hashPassword(newPassword(password, name));
      // Checked again as part of the insert, so two setups at once cannot both succeed.
      const { changes } = await db.run(
        'INSERT INTO users (username, password, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)',
        name, hash, now().toISOString());
      if (!changes) throw new AppError(409, 'A login has already been created. Sign in instead.');
      await clearTries('setup');
      return startSession(await db.get('SELECT * FROM users'), remember === true, client);
    },

    // Returns { needCode: true } when the password is right and the phone code is still to come.
    async login({ username, password, remember, code }, client) {
      const limit = await countSignIn(client);
      const user = await db.get('SELECT * FROM users WHERE username = ?', typeof username === 'string' ? username.trim() : '');
      // An unknown username takes as long as a wrong password, so neither reveals which it was.
      const stored = user?.password ?? (decoy ??= await hashPassword(crypto.randomBytes(16).toString('hex')));
      const valid = await checkPassword(password, stored);
      if (!user || !valid) throw new AppError(400, 'Wrong username or password.');
      if (user.totp) {
        if (!code) return { needCode: true };
        await countTry(limit.codeKey, 10, DAY);
        if (!await useCode(user, code)) throw new AppError(400, 'That code is wrong or was already used. Wait for a new one and try again.');
        await clearTries(limit.codeKey);
      }
      await limit.clear();
      return startSession(user, remember === true, client);
    },

    // Returns the signed-in user, or null. Sessions in use are extended once half their time is gone.
    async session(token) {
      if (!token) return null;
      const t = time();
      const row = await db.get(
        `SELECT s.token, s.remember, s.expires, u.id, u.username, u.totp FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token = ? AND s.expires > ? AND s.created > ?`, sha256(token), t, t - MAX_SESSION_MS);
      if (!row) return null;
      const renewed = row.expires - t < lifetime(row.remember) / 2;
      if (renewed) await db.run('UPDATE sessions SET expires = ? WHERE token = ?', t + lifetime(row.remember), row.token);
      return { id: row.id, username: row.username, twoStep: Boolean(row.totp), remember: Boolean(row.remember), renewed };
    },

    async logout(token) {
      if (token) await db.run('DELETE FROM sessions WHERE token = ?', sha256(token));
    },

    async changePassword(session, token, { current, password }, client) {
      newPassword(password, session.username);
      const user = await confirmPassword(session, current);
      await db.run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(password), user.id);
      // In case someone else knew the old password.
      await signOutOthers(user.id, token, client.device);
    },

    // Two-step sign-in is only switched on once a code proves the phone is set up.
    async startTwoStep(session, { password }) {
      const user = await confirmPassword(session, password);
      const secret = toBase32(crypto.randomBytes(20));
      await db.run('UPDATE users SET pending = ?, pending_expires = ? WHERE id = ?', secret, time() + ENROLL_MS, user.id);
      const name = encodeURIComponent(user.username);
      const label = name.length <= 50 ? `3DHatch:${name}` : '3DHatch';
      return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=3DHatch` };
    },

    async confirmTwoStep(session, token, { code }, client) {
      const user = await db.get('SELECT * FROM users WHERE id = ?', session.id);
      if (!user?.pending || user.pending_expires <= time()) throw new AppError(400, 'This took too long. Start again to get a new QR code.');
      await countTry(`enroll:${session.id}`, 10, ENROLL_MS);
      const step = matchingStep(user.pending, tidyCode(code), time(), 0);
      if (step === null) throw new AppError(400, 'That code is wrong. Check that your phone sets its time automatically, then try the next code.');
      const recoveryCodes = Array.from({ length: 8 }, randomCode);
      const { changes } = await db.run(
        'UPDATE users SET totp = pending, totp_step = ?, recovery = ?, pending = NULL, pending_expires = 0 WHERE id = ? AND pending = ?',
        step, JSON.stringify(recoveryCodes.map((c) => sha256(tidyCode(c)))), session.id, user.pending);
      if (!changes) throw new AppError(409, 'Two-step sign-in was already set up. Reload the page.');
      await clearTries(`enroll:${session.id}`);
      await signOutOthers(session.id, token, client.device);
      return { recoveryCodes };
    },

    async stopTwoStep(session, { password }) {
      const user = await confirmPassword(session, password);
      await db.run("UPDATE users SET totp = NULL, totp_step = 0, recovery = '[]' WHERE id = ?", user.id);
    },
  };
}

module.exports = { createAuth, totp };
