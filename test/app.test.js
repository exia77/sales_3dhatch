'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localDay, localTime } = require('../store');
const { createApp } = require('../server');
const { freshDb, freshStore } = require('./helper');
const { openStore } = require('../store');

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

// Bulk prices, as on the shop's price lists: ₱149, or ₱139 each for 5+, ₱129 each for 10+.
const BULK = [{ min: 10, price: 12900 }, { min: 5, price: 13900 }];
const bulkItem = (color, over = {}) => item({ name: 'Fluffy Tails', sku: '', color, price: 14900, cost: 4000, stock: 20, bulk_prices: BULK, ...over });

test('a sale uses the bulk price, counting every colour of the same item together', async () => {
  const store = await freshStore();
  const red = await store.createProduct(bulkItem('Red'));
  const blue = await store.createProduct(bulkItem('Blue'));
  const other = await store.createProduct(item({ sku: 'X', price: 15000 }));
  assert.deepEqual(red.bulk_prices, [{ min: 5, price: 13900 }, { min: 10, price: 12900 }]);

  const four = await store.createSale({ items: [{ product_id: red.id, qty: 2 }, { product_id: blue.id, qty: 2 }, { product_id: other.id, qty: 9 }], payment: 'Cash' });
  assert.deepEqual(four.items.map((i) => i.price), [14900, 14900, 15000]); // 4 pieces: no bulk price; other items have none

  const five = await store.createSale({ items: [{ product_id: red.id, qty: 3 }, { product_id: blue.id, qty: 2 }], payment: 'Cash', expected_total: 5 * 13900 });
  assert.deepEqual(five.items.map((i) => i.price), [13900, 13900]);
  assert.equal(five.total, 69500);
  assert.equal(five.total - five.cost, 69500 - 5 * 4000);

  const ten = await store.createSale({ items: [{ product_id: red.id, qty: 10 }], payment: 'Cash', discount: 900 });
  assert.equal(ten.total, 10 * 12900 - 900);
  // A total worked out at the full price is refused, so the screen catches up.
  await assert.rejects(store.createSale({ items: [{ product_id: blue.id, qty: 5 }], payment: 'Cash', expected_total: 5 * 14900 }), /price changed/);
});

test('bulk prices are checked, and kept only for items that are sold', async () => {
  const store = await freshStore();
  const bad = (bulk_prices) => store.createProduct(bulkItem('Red', { bulk_prices }));
  await assert.rejects(bad([{ min: 5, price: 15900 }]), /higher than for fewer pieces/);
  await assert.rejects(bad([{ min: 5, price: 13900 }, { min: 10, price: 14500 }]), /higher than for fewer pieces/);
  await assert.rejects(bad([{ min: 5, price: 13900 }, { min: 5, price: 12900 }]), /two bulk prices for 5 pieces/);
  await assert.rejects(bad([{ min: 1, price: 13900 }]), /at least 2/);
  await assert.rejects(bad([{ min: 5, price: 0 }]), /Enter the price for 5\+ pieces/);
  await assert.rejects(bad('5+ 139'), /bulk prices again/);
  assert.equal((await store.products()).length, 0);

  const supply = await store.createProduct(bulkItem('Red', { for_sale: false }));
  assert.deepEqual(supply.bulk_prices, []);
  const p = await store.createProduct(bulkItem('Red'));
  const cleared = await store.updateProduct(p.id, { ...bulkItem('Red'), bulk_prices: [] });
  assert.deepEqual(cleared.bulk_prices, []);
  const plain = await store.createProduct(item({ sku: 'Y' })); // made without bulk prices, as before
  assert.deepEqual(plain.bulk_prices, []);
});

test('the price lists add their bulk prices to the matching items once', async () => {
  const db = await freshDb();
  const first = await openStore(db);
  const add = (name, color, price, over = {}) => first.createProduct(item({ name, color, sku: '', price, ...over }));
  const pickleball = await add('Katinko Pickleball', '3g', 15900, { stock: 20 });
  const holder = await add('Katinko Holder', '3g', 14900);
  const santa = await add('Santa Keychain', 'Red', 15900);
  const mine = await add('Fluffy Tails', 'Pink', 14900, { bulk_prices: [{ min: 3, price: 14000 }] });
  const cheap = await add('Gingerbread Clicker', '', 10000); // cheaper than its list's bulk prices
  const other = await add('Dragon', '', 15000);
  // An app that already had these items when it got the price lists.
  await db.run("DELETE FROM settings WHERE key = 'priceListsAdded'");
  const store = await openStore(db);
  const bulk = async (p) => (await store.products()).find((x) => x.id === p.id).bulk_prices.map((t) => [t.min, t.price / 100]);
  assert.deepEqual(await bulk(pickleball), [[3, 155], [5, 149], [10, 145], [20, 139], [50, 129]]);
  assert.deepEqual(await bulk(holder), [[3, 139], [6, 135], [12, 129], [20, 119], [50, 109]]);
  assert.deepEqual(await bulk(santa), [[5, 149], [10, 139], [20, 129], [50, 119]]);
  assert.deepEqual(await bulk(mine), [[3, 140]]); // bulk prices set by hand are kept
  assert.deepEqual(await bulk(cheap), []);
  assert.deepEqual(await bulk(other), []);
  assert.equal((await store.settings()).priceListsAdded, undefined);

  // 12 pickleball holders: ₱145 each.
  const sale = await store.createSale({ items: [{ product_id: pickleball.id, qty: 12 }], payment: 'Cash' });
  assert.equal(sale.total, 12 * 14500);

  // Bulk prices removed in Inventory stay removed.
  await store.updateProduct(santa.id, { ...item({ name: 'Santa Keychain', color: 'Red', sku: '', price: 15900 }), bulk_prices: [] });
  assert.deepEqual(await bulk(santa), []);
  await openStore(db);
  assert.deepEqual(await bulk(santa), []);
});

test('an order item from Messenger priced later in Inventory gets its bulk price', async () => {
  const store = await freshStore();
  const o = await store.createOrder({ customer: 'Ana', items: [{ name: 'Santa', qty: 6, price: 0, new_product: { name: 'Santa' } }] }, { psid: '1' });
  const santa = (await store.products()).find((p) => p.name === 'Santa');
  await store.updateProduct(santa.id, { ...item({ name: 'Santa', sku: '', price: 15900 }), bulk_prices: [{ min: 5, price: 14900 }] });
  const priced = await store.order(o.id);
  assert.deepEqual([priced.items[0].price, priced.total], [14900, 6 * 14900]);
});
