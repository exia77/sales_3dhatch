'use strict';
// Sign-in: one owner account, scrypt password hashes, and sessions kept in the database.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { AppError } = require('./errors');

const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 3 };
const HOUR = 60 * 60 * 1000;
const REMEMBER_MS = 30 * 24 * HOUR; // "Remember me" ticked
const SHORT_MS = 12 * HOUR; // not ticked: also ends when the browser closes
const MAX_TRIES = 5;
const WAIT_MS = 60 * 1000;

const derive = (password, salt, { N, r, p }) =>
  scrypt(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r });

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function checkPassword(password, stored) {
  const [, N, r, p, salt, key] = stored.split('$');
  const expected = Buffer.from(key, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, expected);
}

// Only a hash of the session token is stored, so a copy of the database cannot be used to sign in.
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

function newPassword(value) {
  if (typeof value !== 'string' || value.length < 8) throw new AppError(400, 'Use a password with at least 8 characters.');
  if (value.length > 200) throw new AppError(400, 'That password is too long (max 200 characters).');
  return value;
}

function createAuth(db, { now = () => new Date() } = {}) {
  db.exec(`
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
  `);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const time = () => now().getTime();
  const lifetime = (remember) => (remember ? REMEMBER_MS : SHORT_MS);

  const tries = new Map();
  // Counted before the password is checked, so many requests at once cannot get extra guesses.
  function countTry(client) {
    const t = time();
    for (const [key, entry] of tries) if (entry.expires <= t) tries.delete(key);
    const entry = tries.get(client) ?? { count: 0, expires: 0 };
    if (entry.count >= MAX_TRIES) {
      throw new AppError(429, `Too many wrong passwords. Try again in ${Math.ceil((entry.expires - t) / 1000)} seconds.`);
    }
    tries.set(client, { count: entry.count + 1, expires: t + WAIT_MS });
  }

  function startSession(user, remember) {
    const token = crypto.randomBytes(32).toString('base64url');
    run('DELETE FROM sessions WHERE expires <= ?', time());
    run('INSERT INTO sessions (token, user_id, remember, expires) VALUES (?, ?, ?, ?)',
      tokenHash(token), user.id, remember ? 1 : 0, time() + lifetime(remember));
    return { token, remember: Boolean(remember), username: user.username };
  }

  const setupNeeded = () => !get('SELECT 1 FROM users');
  let decoy;

  return {
    setupNeeded,
    rememberSeconds: REMEMBER_MS / 1000,

    async setup({ username, password, remember }) {
      const name = typeof username === 'string' ? username.trim() : '';
      if (name.length < 3 || name.length > 40) throw new AppError(400, 'Use a username with 3 to 40 characters.');
      const hash = await hashPassword(newPassword(password));
      // Checked again as part of the insert, so two setups at once cannot both succeed.
      const { changes } = run(
        'INSERT INTO users (username, password, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)',
        name, hash, now().toISOString());
      if (!changes) throw new AppError(409, 'A login has already been created. Sign in instead.');
      return startSession(get('SELECT * FROM users'), remember === true);
    },

    async login({ username, password, remember }, client) {
      countTry(client);
      const user = get('SELECT * FROM users WHERE username = ?', typeof username === 'string' ? username.trim() : '');
      // An unknown username takes as long as a wrong password, so neither reveals which it was.
      const stored = user?.password ?? (decoy ??= await hashPassword(crypto.randomBytes(16).toString('hex')));
      const valid = typeof password === 'string' && password.length <= 200 && await checkPassword(password, stored);
      if (!user || !valid) throw new AppError(400, 'Wrong username or password.');
      tries.delete(client);
      return startSession(user, remember === true);
    },

    // Returns the signed-in user, or null. Sessions in use are extended once half their time is gone.
    session(token) {
      if (!token) return null;
      const row = get(
        `SELECT s.token, s.remember, s.expires, u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token = ? AND s.expires > ?`, tokenHash(token), time());
      if (!row) return null;
      const renewed = row.expires - time() < lifetime(row.remember) / 2;
      if (renewed) run('UPDATE sessions SET expires = ? WHERE token = ?', time() + lifetime(row.remember), row.token);
      return { id: row.id, username: row.username, remember: Boolean(row.remember), renewed };
    },

    logout(token) {
      if (token) run('DELETE FROM sessions WHERE token = ?', tokenHash(token));
    },

    async changePassword(session, token, { current, password }, client) {
      newPassword(password);
      countTry(client);
      const user = get('SELECT * FROM users WHERE id = ?', session.id);
      if (typeof current !== 'string' || current.length > 200 || !await checkPassword(current, user.password)) {
        throw new AppError(400, 'Your current password is wrong.');
      }
      tries.delete(client);
      run('UPDATE users SET password = ? WHERE id = ?', await hashPassword(password), user.id);
      // Sign out every other device, in case someone else knew the old password.
      run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', user.id, tokenHash(token));
    },
  };
}

module.exports = { createAuth };
