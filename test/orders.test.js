'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openFile } = require('../db');
const { openStore } = require('../store');
const { freshStore } = require('./helper');

async function shop() {
  const store = await freshStore();
  const add = (name, stock) => store.createProduct({ name, sku: '', category: 'Toys', unit: 'pcs', for_sale: true, cost: 5000, price: 15000, low_stock: 0, stock });
  const [dragon, planter] = [await add('Dragon', 3), await add('Planter', 0)];
  const stock = async () => (await store.products()).filter((p) => !p.custom).map((p) => p.stock);
  return { store, dragon, planter, stock };
}
const line = (p, over = {}) => ({ product_id: p.id, qty: 1, price: p.price, from_stock: false, ...over });

test('an order moves through its steps and becomes a sale', async () => {
  const { store, dragon, planter, stock } = await shop();
  const o = await store.createOrder({
    customer: 'Ana', contact: '0917', due: '2026-12-20', discount: 1000, paid: 10000,
    items: [line(dragon, { qty: 2, from_stock: true }), line(planter, { qty: 3, price: 12000 }), { name: 'Name plate', qty: 1, price: 30000, cost: 8000 }],
  });
  assert.deepEqual([o.status, o.total, o.paid], ['new', 95000, 10000]);
  assert.deepEqual(await stock(), [3, 0]); // nothing leaves stock until the order is completed
  assert.equal((await store.sales()).length, 0);
  await store.setOrderStatus(o.id, { status: 'printing' });
  await store.setOrderStatus(o.id, { status: 'ready' });
  const done = await store.completeOrder(o.id, { payment: 'GCash', expected_total: 95000 });
  assert.deepEqual([done.status, done.paid], ['done', 10000]); // the deposit stays on record
  assert.deepEqual(done.events.map((e) => e.event), ['Order created', 'Printing started', 'Ready', 'Completed']);

  const sale = await store.sale(done.sale_id);
  assert.deepEqual([sale.customer, sale.total, sale.cost, sale.payment], ['Ana', 95000, 33000, 'GCash']);
  assert.deepEqual(sale.items.map((i) => [i.name, i.qty, i.price]), [['Dragon', 2, 15000], ['Planter', 3, 12000], ['Name plate', 1, 30000]]);
  assert.deepEqual(await stock(), [1, 0]);
  assert.deepEqual((await store.movements(planter.id)).map((m) => [m.reason, m.change]), [['Sale', -3], ['Printed for an order', 3]]);
});

test('completing twice, even at once, records one sale', async () => {
  const { store, dragon, stock } = await shop();
  const o = await store.createOrder({ customer: 'Ana', items: [line(dragon, { from_stock: true })] });
  await Promise.all([1, 2].map(() => store.completeOrder(o.id, { payment: 'Cash' })));
  await store.completeOrder(o.id, { payment: 'Cash' });
  assert.deepEqual([(await store.sales()).length, await stock()], [1, [2, 0]]);
});

test('completing is refused, and changes nothing, when stock ran out', async () => {
  const { store, dragon, stock } = await shop();
  const o = await store.createOrder({ customer: 'Ana', items: [line(dragon, { qty: 2, from_stock: true }), line(dragon, { qty: 2, from_stock: true })] });
  await assert.rejects(store.completeOrder(o.id, { payment: 'Cash' }), /Only 3 pcs of Dragon.*Print to order/);
  assert.deepEqual([(await store.order(o.id)).status, (await store.sales()).length, await stock()], ['new', 0, [3, 0]]);
  await store.updateOrder(o.id, { customer: 'Ana', items: [line(dragon, { qty: 4 })] });
  await store.completeOrder(o.id, { payment: 'Cash' });
  assert.deepEqual(await stock(), [3, 0]);
});

test('voiding the sale reopens the order, and it can be completed again without extra stock', async () => {
  const { store, planter, stock } = await shop();
  const o = await store.createOrder({ customer: 'Ana', items: [line(planter, { qty: 2 }), { name: 'Trophy', qty: 1, price: 5000 }] });
  const { sale_id: first } = await store.completeOrder(o.id, { payment: 'Cash' });
  await assert.rejects(store.setOrderStatus(o.id, { status: 'new' }), /Void its sale/);
  await store.voidSale(first);
  const open = await store.order(o.id);
  assert.deepEqual([open.status, open.sale_id, await stock()], ['ready', null, [3, 2]]);
  await store.completeOrder(o.id, { payment: 'Cash' });
  assert.deepEqual([await stock(), (await store.sales()).filter((s) => !s.voided_at).length], [[3, 0], 1]);
});

test('agreed prices stay, cancelled orders can be reopened, closed ones cannot be edited', async () => {
  const { store, dragon } = await shop();
  const input = { customer: 'Ana', items: [line(dragon)] };
  const o = await store.createOrder(input);
  await store.updateProduct(dragon.id, { ...dragon, price: 99900 });
  await store.setArchived(dragon.id, true);
  assert.equal((await store.updateOrder(o.id, { ...input, note: 'Blue' })).total, 15000); // already on the order
  await assert.rejects(store.createOrder(input), /not for sale/);
  await store.setOrderStatus(o.id, { status: 'cancelled' });
  await assert.rejects(store.updateOrder(o.id, input), /already cancelled/);
  await assert.rejects(store.completeOrder(o.id, { payment: 'Cash' }), /already cancelled/);
  await store.setOrderStatus(o.id, { status: 'new' });
  await assert.rejects(store.completeOrder(o.id, { payment: 'Cash', expected_total: 1 }), /changed since/);
  await store.completeOrder(o.id, { payment: 'Cash' });
  await assert.rejects(store.updateOrder(o.id, input), /already completed/);
});

test('lists are sorted by due date and can be searched', async () => {
  const { store, dragon } = await shop();
  const add = (customer, due, over) => store.createOrder({ customer, due, items: [line(dragon)], ...over });
  await add('No date', '');
  await add('Later', '2026-12-30');
  await add('Sooner', '2026-12-15', { contact: 'fb.com/sooner', delivery: 'JT123' });
  const gone = await add('Gone', '2026-12-01');
  await store.setOrderStatus(gone.id, { status: 'cancelled' });
  const names = async (query) => (await store.orders(query)).map((o) => o.customer);
  assert.deepEqual(await names(), ['Sooner', 'Later', 'No date']);
  assert.deepEqual(await names({ view: 'cancelled' }), ['Gone']);
  assert.deepEqual(await names({ q: 'jt123' }), ['Sooner']);
  assert.deepEqual(await names({ q: '#0002' }), ['Later']);
  assert.equal((await names({ q: 'dragon' })).length, 3);
  await assert.rejects(store.orders({ view: 'x' }), /Choose which/);
});

test('bad orders are refused, and a retry creates one order', async () => {
  const { store, dragon } = await shop();
  const good = { customer: 'Ana', items: [line(dragon)] };
  for (const [bad, message] of [[{ customer: ' ' }, /Customer is required/], [{ items: [] }, /at least one item/], [{ items: [{ qty: 1, price: 100 }] }, /Custom item name/],
    [{ items: [line(dragon, { qty: 0 })] }, /Quantity/], [{ items: [line(dragon, { price: -1 })] }, /Price/], [{ discount: 15001 }, /discount/],
    [{ paid: 15001 }, /amount paid/], [{ due: 'soon' }, /valid date/], [{ items: [line({ id: 999, price: 1 })] }, /no longer exists/]]) {
    await assert.rejects(store.createOrder({ ...good, ...bad }), message);
  }
  const [a, b] = await Promise.all([1, 2].map(() => store.createOrder({ ...good, ref: 'same' })));
  assert.deepEqual([a.id, (await store.orders()).length], [b.id, 1]);
});

test('the hidden product for custom items cannot be changed or sold directly', async () => {
  const { store } = await shop();
  const o = await store.createOrder({ customer: 'Ana', items: [{ name: 'Trophy', qty: 1, price: 5000 }] });
  await store.completeOrder(o.id, { payment: 'Cash' });
  const hidden = (await store.products()).find((p) => p.custom);
  await assert.rejects(store.setArchived(hidden.id, false), /no longer exists/);
  await assert.rejects(store.changeStock(hidden.id, { mode: 'add', qty: 1 }), /no longer exists/);
  await assert.rejects(store.createSale({ items: [{ product_id: hidden.id, qty: 1 }], payment: 'Cash' }), /not for sale/);
});

test('a database from before orders existed is upgraded and keeps its records', async () => {
  const db = openFile(':memory:');
  await db.script(`CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT 'pcs', for_sale INTEGER NOT NULL DEFAULT 1, cost INTEGER NOT NULL DEFAULT 0, price INTEGER NOT NULL DEFAULT 0,
    stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0), low_stock INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    INSERT INTO products (name, price, stock, created_at) VALUES ('Old', 100, 2, 'then');`);
  const store = await openStore(db);
  const o = await store.createOrder({ customer: 'Ana', items: [{ product_id: 1, qty: 1, price: 100, from_stock: true }] });
  await store.completeOrder(o.id, { payment: 'Cash' });
  assert.equal((await store.products())[0].stock, 1);
});

test('the order date starts as today, can be changed to an earlier day, and not to the future', async () => {
  const { store, dragon } = await shop();
  const { localDay } = require('../store');
  const o = await store.createOrder({ customer: 'Ana', items: [line(dragon)] });
  assert.equal(o.ordered, localDay());
  const input = { customer: 'Ana', items: [line(dragon)] };
  assert.equal((await store.updateOrder(o.id, input)).ordered, localDay()); // left as it was
  const moved = await store.updateOrder(o.id, { ...input, ordered: '2026-01-05' });
  assert.equal(moved.ordered, '2026-01-05');
  assert.equal(moved.events.at(-1).event, 'Order date changed to 2026-01-05');
  await assert.rejects(store.updateOrder(o.id, { ...input, ordered: '2999-01-01' }), /cannot be in the future/);
  assert.equal((await store.createOrder({ customer: 'Ben', ordered: '2026-01-02', items: [line(dragon)] })).ordered, '2026-01-02');
});

test('orders made before order dates existed get the day they were added', async () => {
  const db = openFile(':memory:');
  const first = await openStore(db);
  const p = await first.createProduct({ name: 'Dragon', sku: '', category: '', unit: 'pcs', for_sale: true, cost: 0, price: 100, low_stock: 0, stock: 1 });
  const o = await first.createOrder({ customer: 'Ana', items: [{ product_id: p.id, qty: 1, price: 100 }] });
  await db.run("UPDATE orders SET created_at = '2026-03-04T05:00:00.000Z'");
  await db.run('ALTER TABLE orders DROP COLUMN ordered'); // as in a database from the last version
  const again = await openStore(db);
  assert.equal((await again.order(o.id)).ordered, require('../store').localDay(new Date('2026-03-04T05:00:00.000Z')));
});
