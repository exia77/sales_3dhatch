'use strict';
// The app on Vercel. Every request that is not a file in /public comes here (see vercel.json).
const { openTurso } = require('../db');
const { createHandler, readPublicUrl } = require('../server');
const { openStore } = require('../store');

// Vercel's clock is always UTC. Sales must be counted by the shop's own day.
process.env.SHOP_TIMEZONE ||= 'Asia/Manila';

let ready = null;

async function start() {
  const { env } = process;
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error('Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in the Vercel project settings, then redeploy. See DEPLOY.md.');
  }
  const address = env.PUBLIC_URL || (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`);
  if (!address) throw new Error('Add PUBLIC_URL in the Vercel project settings, then redeploy. See DEPLOY.md.');
  const store = await openStore(openTurso(env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN));
  return createHandler(store, { publicUrl: readPublicUrl(address), setupCode: env.SETUP_CODE, log: (message) => console.log(message) });
}

module.exports = async (req, res) => {
  let handler;
  try {
    ready ??= start();
    handler = await ready;
  } catch (err) {
    ready = null; // try again on the next request
    console.error(err.message);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'The app is not set up correctly yet. The reason is in the Vercel logs.' }));
    return;
  }
  await handler(req, res);
};
