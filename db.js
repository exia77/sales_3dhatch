'use strict';
// One small interface over two databases: a file on this computer, or Turso when the app is on Vercel.
// Both give { get, all, run } and tx(fn), where fn receives the same three for use inside the transaction.

function openFile(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
  const direct = {
    get: async (sql, ...args) => db.prepare(sql).get(...args),
    all: async (sql, ...args) => db.prepare(sql).all(...args),
    run: async (sql, ...args) => {
      const { changes, lastInsertRowid } = db.prepare(sql).run(...args);
      return { changes: Number(changes), id: Number(lastInsertRowid) };
    },
  };
  // There is one connection, so requests take turns. Otherwise one could land inside another's transaction.
  let last = Promise.resolve();
  const inTurn = (fn) => {
    const result = last.then(fn);
    last = result.catch(() => {});
    return result;
  };
  return {
    get: (...args) => inTurn(() => direct.get(...args)),
    all: (...args) => inTurn(() => direct.all(...args)),
    run: (...args) => inTurn(() => direct.run(...args)),
    script: (sql) => inTurn(async () => db.exec(sql)),
    tx: (fn) => inTurn(async () => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(direct);
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }),
    close: () => inTurn(async () => db.close()),
  };
}

function openTurso(url, authToken) {
  const { createClient } = require('@libsql/client/http');
  const client = createClient({ url, authToken });
  const rows = (result) => result.rows.map((row) => Object.fromEntries(result.columns.map((name, i) => [name, row[i]])));
  const wrap = (target) => ({
    get: async (sql, ...args) => rows(await target.execute({ sql, args }))[0],
    all: async (sql, ...args) => rows(await target.execute({ sql, args })),
    run: async (sql, ...args) => {
      const { rowsAffected, lastInsertRowid } = await target.execute({ sql, args });
      return { changes: rowsAffected, id: Number(lastInsertRowid ?? 0) };
    },
  });
  return {
    ...wrap(client),
    script: (sql) => client.executeMultiple(sql),
    async tx(fn) {
      const transaction = await client.transaction('write');
      try {
        const result = await fn(wrap(transaction));
        await transaction.commit();
        return result;
      } finally {
        transaction.close(); // undoes everything if it was not committed
      }
    },
    close: async () => client.close(),
  };
}

module.exports = { openFile, openTurso };
