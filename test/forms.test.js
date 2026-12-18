'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHandler } = require('../server');
const { createForms, formsFromEnv } = require('../forms');
const { freshStore } = require('./helper');

const KEY = 'a-test-key-that-is-long-enough-1234567890';

// A shop with the Google Form connected, and a way to call the app the way the form's script does.
async function shop(t) {
  const store = await freshStore();
  const dragon = await store.createProduct({ name: 'Dragon', sku: '', category: 'Toys', unit: 'pcs', for_sale: true, cost: 5000, price: 25000, low_stock: 0, stock: 5 });
  const forms = createForms(store, { secret: KEY });
  const server = http.createServer(createHandler(store, { forms })).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => { server.closeAllConnections(); server.close(); await store.close(); });
  const call = (method, path, body, key = KEY) => new Promise((resolve, reject) => {
    const headers = { Host: 'localhost', ...(key && { Authorization: `Bearer ${key}` }), ...(body && { 'Content-Type': 'application/json' }) };
    const req = http.request({ port: server.address().port, host: '127.0.0.1', method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  return { store, dragon, call };
}

const answer = (over = {}) => ({
  id: 'resp-1', submitted: '2026-01-02T03:04:05.000Z', customer: 'Ana Reyes', phone: '0917 123 4567', email: 'ana@example.com',
  items: '2 dragons, blue\n1 name keychain ANA', delivery: 'Pickup', due: '2030-01-15', note: 'Gift wrap please', ...over,
});

test('the form needs its key, and each answer is kept once', async (t) => {
  const { store, call } = await shop(t);
  assert.equal((await call('POST', '/forms/requests', { responses: [answer()] }, '')).status, 401);
  assert.equal((await call('POST', '/forms/requests', { responses: [answer()] }, 'wrong-key')).status, 401);
  assert.equal((await call('GET', '/forms/mail', null, 'wrong-key')).status, 401);
  assert.equal((await store.requests()).length, 0);

  const first = await call('POST', '/forms/requests', { responses: [answer(), answer({ id: 'resp-2', customer: '' })] });
  assert.deepEqual(first, { status: 200, data: { added: 1, skipped: [{ ref: 'resp-2', problem: 'no name or no items' }] } });
  assert.equal((await call('POST', '/forms/requests', { responses: [answer()] })).data.added, 0); // sent again by the script

  const [r] = await store.requests();
  assert.deepEqual([r.customer, r.phone, r.email, r.items, r.due, r.delivery, r.note, r.status],
    ['Ana Reyes', '0917 123 4567', 'ana@example.com', '2 dragons, blue\n1 name keychain ANA', '2030-01-15', 'Pickup', 'Gift wrap please', 'pending']);
});

test('an unreadable date goes in the note, and a bad email is dropped', async (t) => {
  const { store, call } = await shop(t);
  await call('POST', '/forms/requests', { responses: [answer({ due: 'before Christmas', email: 'not an email' })] });
  const [r] = await store.requests();
  assert.deepEqual([r.due, r.note, r.email], ['', 'Gift wrap please\nNeeded by: before Christmas', '']);
});

test('approving makes the order, once, and the customer is emailed at each step', async (t) => {
  const { store, dragon, call } = await shop(t);
  await call('POST', '/forms/requests', { responses: [answer()] });
  const [r] = await store.requests();

  // The "received" email, until the script says it went out.
  let { messages } = (await call('GET', '/forms/mail')).data;
  assert.deepEqual(messages.map((m) => [m.id, m.to, m.kind]), [[r.id, 'ana@example.com', 'received']]);
  assert.match(messages[0].body, /Hi Ana Reyes,[\s\S]*You asked for:\n2 dragons, blue\n1 name keychain ANA/);
  await call('POST', '/forms/mail/sent', { sent: [{ id: r.id, kind: 'received' }] });
  assert.deepEqual((await call('GET', '/forms/mail')).data.messages, []);

  const body = {
    customer: r.customer, contact: r.phone, due: r.due, delivery: r.delivery, ordered: r.day, note: `Asked for:\n${r.items}`, paid: 10000,
    items: [{ product_id: dragon.id, qty: 2, price: 25000, from_stock: true }, { product_id: null, name: 'Name keychain ANA', qty: 1, price: 8000 }],
  };
  const o = await store.approveRequest(r.id, body);
  assert.deepEqual([o.status, o.total, o.ref, o.ordered, o.note], ['new', 58000, 'form:resp-1', r.day, 'Asked for:\n2 dragons, blue\n1 name keychain ANA']);
  assert.deepEqual(o.events.map((e) => e.event), ['Approved from the order form']);
  assert.deepEqual(await store.requests(), []);
  await assert.rejects(store.approveRequest(r.id, body), /already approved/);
  await assert.rejects(store.rejectRequest(r.id, {}), /already approved/);
  assert.equal((await store.orders()).length, 1);

  ({ messages } = (await call('GET', '/forms/mail')).data);
  assert.deepEqual(messages.map((m) => m.kind), ['decided']);
  assert.match(messages[0].subject, new RegExp(`order #${String(o.id).padStart(4, '0')} confirmed`));
  assert.match(messages[0].body, /2 × Dragon: ₱500\.00\n1 × Name keychain ANA: ₱80\.00\nTotal: ₱580\.00\nPaid: ₱100\.00\nLeft to pay: ₱480\.00/);
  await call('POST', '/forms/mail/sent', { sent: [{ id: r.id, kind: 'decided' }] });
  assert.deepEqual((await call('GET', '/forms/mail')).data.messages, []);
});

test('an approval with a mistake changes nothing', async (t) => {
  const { store, call } = await shop(t);
  await call('POST', '/forms/requests', { responses: [answer()] });
  const [r] = await store.requests();
  await assert.rejects(store.approveRequest(r.id, { customer: 'Ana', items: [] }), /at least one item/);
  assert.equal((await store.requests()).length, 1);
  assert.equal((await store.orders()).length, 0);
});

test('rejecting sends the reason, and a decision made first replaces the "received" email', async (t) => {
  const { store, call } = await shop(t);
  await call('POST', '/forms/requests', { responses: [answer(), answer({ id: 'resp-2', email: '' })] });
  const [r, noEmail] = await store.requests();
  await store.rejectRequest(r.id, { reason: 'We are fully booked until January.' });
  await store.rejectRequest(noEmail.id, {});
  const { messages } = (await call('GET', '/forms/mail')).data;
  assert.deepEqual(messages.map((m) => [m.id, m.kind]), [[r.id, 'decided']]); // nothing for the one without an email
  assert.match(messages[0].body, /cannot take your order request this time\.\n\nWe are fully booked until January\./);
  await call('POST', '/forms/mail/sent', { sent: [{ id: r.id, kind: 'decided' }, { id: r.id, kind: 'received' }] });
  assert.deepEqual((await call('GET', '/forms/mail')).data.messages, []);
  assert.deepEqual(await store.requests(), []);
  assert.equal((await store.orders()).length, 0);
});

test('without the form connected its addresses do not exist, and a short key is refused', async (t) => {
  const store = await freshStore();
  const server = http.createServer(createHandler(store, {})).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => { server.closeAllConnections(); server.close(); await store.close(); });
  const status = await new Promise((resolve) => {
    http.request({ port: server.address().port, host: '127.0.0.1', method: 'GET', path: '/forms/mail', headers: { Host: 'localhost', Authorization: `Bearer ${KEY}` } },
      (res) => { res.resume(); resolve(res.statusCode); }).end();
  });
  assert.equal(status, 404);
  const logged = [];
  assert.equal(formsFromEnv(store, { FORMS_SECRET: 'too-short' }, (m) => logged.push(m)), null);
  assert.match(logged[0], /at least 32 characters/);
  assert.equal(formsFromEnv(store, {}, () => {}), null);
  assert.ok(formsFromEnv(store, { FORMS_SECRET: KEY }, () => {}));
});
