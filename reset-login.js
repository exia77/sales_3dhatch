'use strict';
// Forgotten login: removes it so the app asks for a new one. Items, sales and stock are not touched.
// With TURSO_DATABASE_URL and TURSO_AUTH_TOKEN set, this resets the online app instead of the one on this computer.
const fs = require('node:fs');
const path = require('node:path');
const { openFile, openTurso } = require('./db');

async function main() {
  const { env } = process;
  const online = Boolean(env.TURSO_DATABASE_URL);
  const file = path.join(env.DATA_DIR ?? path.join(__dirname, 'data'), '3dhatch.db');
  if (!online && !fs.existsSync(file)) {
    console.log('There is no 3DHatch database yet. Start the app to create a login.');
    return;
  }
  const db = online ? openTurso(env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN) : openFile(file);
  await db.tx(async (q) => {
    for (const table of ['sessions', 'devices', 'limits', 'users']) {
      if (await q.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?", table)) await q.run(`DELETE FROM ${table}`);
    }
  });
  await db.close();
  console.log(`Login removed from ${online ? 'the online app' : 'this computer'}. Your items and sales are unchanged.`);
  console.log(online ? 'Open your website and use your SETUP_CODE to create a new login.' : 'Open the app on this computer to create a new login.');
}

main().catch((err) => { console.error(err.message); process.exit(1); });
