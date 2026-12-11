'use strict';
// Forgotten password: removes the login so the app asks for a new one. Sales and stock are not touched.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const file = path.join(process.env.DATA_DIR ?? path.join(__dirname, 'data'), '3dhatch.db');
if (!fs.existsSync(file)) {
  console.log('There is no 3DHatch database yet. Start the app to create a login.');
  process.exit();
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'users'").get()) db.exec('DELETE FROM users');
db.close();
console.log('Login removed. Your items and sales are unchanged.\nOpen the app on this computer to create a new username and password.');
