'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openStore, localDay } = require('../store');
const { createApp } = require('../server');

const item = (over = {}) => ({
  name: 'Dragon', sku: 'DRG', category: 'Toys', unit: 'pcs', for_sale: true, cost: 5000, price: 15000, low_stock: 2, stock: 10, ...over,
});
const stockOf = (store, id) => store.products().find((p) => p.id === id).stock;

test('a sale lowers stock and records totals and profit', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  const s = store.createSale({ items: [{ product_id: p.id, qty: 3 }], payment: 'Cash', discount: 1000, expected_total: 44000 });
  assert.equal(s.total, 44000);
  assert.equal(stockOf(store, p.id), 7);
  assert.equal(s.total - s.cost, 29000);
  assert.equal(s.day, localDay());
  assert.equal(store.sales({ from: localDay(), to: localDay() }).length, 1);
});

test('overselling is refused and changes nothing, even split across lines', () => {
  const store = openStore(':memory:');
  const a = store.createProduct(item());
  const b = store.createProduct(item({ sku: 'B', stock: 5 }));
  assert.throws(() => store.createSale({
    items: [{ product_id: a.id, qty: 1 }, { product_id: b.id, qty: 3 }, { product_id: b.id, qty: 3 }], payment: 'Cash',
  }), /Only 5/);
  assert.equal(stockOf(store, a.id), 10);
  assert.equal(store.sales().length, 0);
});

test('retrying the same sale records it once', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  const input = { ref: 'abc', items: [{ product_id: p.id, qty: 2 }], payment: 'Cash' };
  assert.equal(store.createSale(input).id, store.createSale(input).id);
  assert.equal(stockOf(store, p.id), 8);
});

test('voiding returns stock once and marks the sale', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  const s = store.createSale({ items: [{ product_id: p.id, qty: 4 }], payment: 'Cash' });
  store.voidSale(s.id);
  assert.equal(stockOf(store, p.id), 10);
  assert.ok(store.sales()[0].voided_at);
  assert.throws(() => store.voidSale(s.id), /already voided/);
  assert.equal(stockOf(store, p.id), 10);
});

test('past sales keep their old price and name after an edit', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  const s = store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash' });
  store.updateProduct(p.id, item({ name: 'New', price: 99900 }));
  assert.deepEqual([store.sale(s.id).items[0].name, store.sale(s.id).total], ['Dragon', 15000]);
  assert.throws(() => store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash', expected_total: 15000 }), /price changed/);
});

test('stock changes: add, remove, count', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  assert.equal(store.changeStock(p.id, { mode: 'add', qty: 5 }).stock, 15);
  assert.equal(store.changeStock(p.id, { mode: 'remove', qty: 2 }).stock, 13);
  assert.equal(store.changeStock(p.id, { mode: 'count', qty: 12 }).stock, 12);
  assert.throws(() => store.changeStock(p.id, { mode: 'remove', qty: 13 }), /Only 12/);
  assert.deepEqual(store.movements(p.id).map((m) => m.change), [-1, -2, 5, 10]);
});

test('bad input, duplicate SKUs and supplies are handled', () => {
  const store = openStore(':memory:');
  const p = store.createProduct(item());
  assert.throws(() => store.createProduct(item({ sku: 'drg' })), /already uses that SKU/);
  assert.throws(() => store.createProduct(item({ name: ' ' })), /Name is required/);
  assert.throws(() => store.createProduct(item({ sku: '', price: -1 })), /Price/);
  const supply = store.createProduct(item({ name: 'PLA', sku: '', for_sale: false }));
  assert.throws(() => store.createSale({ items: [{ product_id: supply.id, qty: 1 }], payment: 'Cash' }), /not for sale/);
  assert.throws(() => store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash', discount: 99999 }), /discount/);
  store.setArchived(p.id, true);
  store.createProduct(item());
  assert.throws(() => store.setArchived(p.id, false), /already uses that SKU/);
});

test('HTTP: JSON only, local host only, safe CSV, working backup', async (t) => {
  const store = openStore(':memory:');
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await store.auth.setup({ username: 'owner', password: 'correct horse' });
  const Cookie = `hatch_session=${token}`;
  const post = (url, body, type = 'application/json') =>
    fetch(base + url, { method: 'POST', headers: { 'Content-Type': type, Cookie }, body: JSON.stringify(body) });

  assert.equal((await post('/api/products', item(), 'text/plain')).status, 415);
  const p = await (await post('/api/products', item({ name: '=HYPERLINK("x")' }))).json();
  assert.equal((await post('/api/sales', { items: [{ product_id: p.id, qty: 99 }], payment: 'Cash' })).status, 409);
  await post('/api/sales', { items: [{ product_id: p.id, qty: 1 }], payment: 'Cash', customer: 'Ana, B' });
  const csv = await (await fetch(`${base}/export/sales.csv`, { headers: { Cookie } })).text();
  assert.match(csv, /"'=HYPERLINK\(""x""\)",1,150,150,0,150,100/);
  assert.match(csv, /"Ana, B"/);
  const backup = Buffer.from(await (await fetch(`${base}/export/backup.db`, { headers: { Cookie } })).arrayBuffer());
  assert.equal(backup.subarray(0, 15).toString(), 'SQLite format 3');
  assert.equal((await fetch(`${base}/../server.js`, { headers: { Cookie } })).status, 404);
  const status = await new Promise((resolve) => require('node:http')
    .get(`${base}/api/products`, { headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(status, 403);
});
