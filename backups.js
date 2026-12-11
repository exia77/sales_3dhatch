'use strict';
// Keeps one automatic copy of the records per day, for the last 14 days.
const fs = require('node:fs');
const path = require('node:path');
const { localDay } = require('./store');

const KEEP = 14;

async function dailyBackup(store, dir, day = localDay()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `auto-${day}.db`);
  if (!fs.existsSync(file) && (await store.products()).length) {
    // Written under another name first, so a half-finished copy is never mistaken for a good one.
    const partial = `${file}.partial`;
    fs.rmSync(partial, { force: true });
    await store.backupTo(partial);
    fs.renameSync(partial, file);
  }
  const copies = fs.readdirSync(dir).filter((f) => /^auto-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const old of copies.slice(0, -KEEP)) fs.rmSync(path.join(dir, old));
}

module.exports = { dailyBackup };
