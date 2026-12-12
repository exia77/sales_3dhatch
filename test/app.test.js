'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localDay, localTime } = require('../store');
const { createApp } = require('../server');
const { freshStore } = require('./helper');

const item = (over = {}) => ({
  name: 'Dragon', sku: 'DRG', category: 'Toys', unit: 'pcs', for_sale: true, cost: 5000, price: 15000, low_stock: 2, stock: 10, ...over,
});
const stockOf = async (store, id) => (await store.products()).find((p) => p.id === id).stock;

test('a sale lowers stock and records totals and profit', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  const s = await store.createSale({ items: [{ product_id: p.id, qty: 3 }], payment: 'Cash', discount: 1000, expected_total: 44000 });
  assert.equal(s.total, 44000);
  assert.equal(await stockOf(store, p.id), 7);
  assert.equal(s.total - s.cost, 29000);
  assert.equal(s.day, localDay());
  assert.equal((await store.sales({ from: localDay(), to: localDay() })).length, 1);
});

test('overselling is refused and changes nothing, even split across lines', async () => {
  const store = await freshStore();
  const a = await store.createProduct(item());
  const b = await store.createProduct(item({ sku: 'B', stock: 5 }));
  await assert.rejects(store.createSale({
    items: [{ product_id: a.id, qty: 1 }, { product_id: b.id, qty: 3 }, { product_id: b.id, qty: 3 }], payment: 'Cash',
  }), /Only 5/);
  assert.equal(await stockOf(store, a.id), 10);
  assert.equal((await store.sales()).length, 0);
});

test('a problem halfway through a sale undoes all of it', async () => {
  const store = await freshStore();
  const a = await store.createProduct(item());
  const b = await store.createProduct(item({ sku: 'B' }));
  await assert.rejects(store.createSale({ items: [{ product_id: a.id, qty: 1 }, { product_id: b.id + 99, qty: 1 }], payment: 'Cash' }), /no longer exists/);
  await assert.rejects(store.createProduct(item({ name: 'Copy', sku: 'b' })), /already uses that SKU/);
  assert.deepEqual([await stockOf(store, a.id), (await store.products()).length, (await store.movements(a.id)).length], [10, 2, 1]);
});

test('retrying the same sale records it once', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  const input = { ref: 'abc', items: [{ product_id: p.id, qty: 2 }], payment: 'Cash' };
  const both = await Promise.all([store.createSale(input), store.createSale(input)]);
  assert.equal(both[0].id, both[1].id);
  assert.equal(await stockOf(store, p.id), 8);
});

test('several sales of the last item at the same moment: only one succeeds', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item({ stock: 1 }));
  const results = await Promise.allSettled([1, 2, 3].map(() => store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash' })));
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(await stockOf(store, p.id), 0);
  assert.equal((await store.sales()).length, 1);
});

test('voiding returns stock once and marks the sale', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  const s = await store.createSale({ items: [{ product_id: p.id, qty: 4 }], payment: 'Cash' });
  await store.voidSale(s.id);
  assert.equal(await stockOf(store, p.id), 10);
  assert.ok((await store.sales())[0].voided_at);
  await assert.rejects(store.voidSale(s.id), /already voided/);
  assert.equal(await stockOf(store, p.id), 10);
});

test('past sales keep their old price and name after an edit', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  const s = await store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash' });
  await store.updateProduct(p.id, item({ name: 'New', price: 99900 }));
  const saved = await store.sale(s.id);
  assert.deepEqual([saved.items[0].name, saved.total], ['Dragon', 15000]);
  await assert.rejects(store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash', expected_total: 15000 }), /price changed/);
});

test('stock changes: add, remove, count', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  assert.equal((await store.changeStock(p.id, { mode: 'add', qty: 5 })).stock, 15);
  assert.equal((await store.changeStock(p.id, { mode: 'remove', qty: 2 })).stock, 13);
  assert.equal((await store.changeStock(p.id, { mode: 'count', qty: 12 })).stock, 12);
  await assert.rejects(store.changeStock(p.id, { mode: 'remove', qty: 13 }), /Only 12/);
  assert.deepEqual((await store.movements(p.id)).map((m) => m.change), [-1, -2, 5, 10]);
});

test('bad input, duplicate SKUs and supplies are handled', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item());
  await assert.rejects(store.createProduct(item({ sku: 'drg' })), /already uses that SKU/);
  await assert.rejects(store.createProduct(item({ name: ' ' })), /Name is required/);
  await assert.rejects(store.createProduct(item({ sku: '', price: -1 })), /Price/);
  const supply = await store.createProduct(item({ name: 'PLA', sku: '', for_sale: false }));
  await assert.rejects(store.createSale({ items: [{ product_id: supply.id, qty: 1 }], payment: 'Cash' }), /not for sale/);
  await assert.rejects(store.createSale({ items: [{ product_id: p.id, qty: 1 }], payment: 'Cash', discount: 99999 }), /discount/);
  await store.setArchived(p.id, true);
  await store.createProduct(item());
  await assert.rejects(store.setArchived(p.id, false), /already uses that SKU/);
});

test('search finds sales by customer, item and number', async () => {
  const store = await freshStore();
  const a = await store.createProduct(item());
  const b = await store.createProduct(item({ name: 'Planter', sku: 'PLT' }));
  await store.createSale({ items: [{ product_id: a.id, qty: 1 }, { product_id: b.id, qty: 2 }], payment: 'Cash', customer: 'Ana' });
  await store.createSale({ items: [{ product_id: a.id, qty: 1 }], payment: 'Cash' });
  const find = async (q) => (await store.sales({ q })).map((s) => [s.id, s.items.length]);
  assert.deepEqual(await find('ANA'), [[1, 2]]);
  assert.deepEqual(await find('plant'), [[1, 2]]);
  assert.deepEqual(await find('#0002'), [[2, 1]]);
  assert.deepEqual(await find(''), [[2, 1], [1, 2]]);
});

test("a sale belongs to the shop's own day, wherever the server is", (t) => {
  t.after(() => { delete process.env.SHOP_TIMEZONE; });
  const at = new Date('2026-12-11T17:30:00Z');
  process.env.SHOP_TIMEZONE = 'Asia/Manila';
  assert.deepEqual([localDay(at), localTime(at)], ['2026-12-12', '01:30']);
  process.env.SHOP_TIMEZONE = 'UTC';
  assert.deepEqual([localDay(at), localTime(at)], ['2026-12-11', '17:30']);
});

test('HTTP: JSON only, local host only, safe CSV, working backup', async (t) => {
  const store = await freshStore();
  const server = createApp(store).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await store.auth.setup({ username: 'owner', password: 'correct horse' }, { ip: 'test' });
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

test('an item keeps its color, and a shade is only kept with a color name', async () => {
  const store = await freshStore();
  const p = await store.createProduct(item({ color: ' Red ', color_hex: '#D22F2F' }));
  assert.equal(p.color, 'Red');
  assert.equal(p.color_hex, '#d22f2f');
  const plain = await store.updateProduct(p.id, item({ color: '', color_hex: '#d22f2f' }));
  assert.equal(plain.color_hex, '');
  await assert.rejects(store.updateProduct(p.id, item({ color: 'Red', color_hex: 'red;x' })), /shade/);
  assert.equal((await store.createProduct(item({ sku: 'OLD' }))).color, ''); // older apps send no color
});
