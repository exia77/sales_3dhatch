'use strict';
const { openFile, openTurso } = require('../db');
const { openStore } = require('../store');

// Set TEST_TURSO_URL to run the same tests against a Turso (libSQL) server on this computer. Its tables are erased.
async function freshDb(file = ':memory:') {
  const url = process.env.TEST_TURSO_URL;
  if (!url) return openFile(file);
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error('TEST_TURSO_URL must be a test server on this computer, because its tables are erased.');
  const db = openTurso(url);
  await db.script(['chat_messages', 'chat_limits', 'movements', 'order_events', 'order_items', 'form_requests', 'orders', 'sale_items', 'sales', 'products', 'settings', 'sessions', 'devices', 'limits', 'users']
    .map((t) => `DROP TABLE IF EXISTS ${t};`).join('\n'));
  return db;
}
const freshStore = async (options) => openStore(await freshDb(), options);

module.exports = { freshDb, freshStore };
