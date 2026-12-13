'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readOrder, readDay, readItem, newItem } = require('../order-text');

const products = [
  { id: 1, name: 'Articulated Dragon', color: 'Blue', price: 25000, stock: 3 },
  { id: 2, name: 'Articulated Dragon', color: 'Red', price: 25000, stock: 0 },
  { id: 3, name: 'Articulated Dragon', color: 'Light blue', price: 26000, stock: 1 },
  { id: 4, name: 'Egg Planter', color: '', price: 18000, stock: 5 },
  { id: 5, name: 'Phone Stand', color: 'Black', price: 15000, stock: 2 },
];
const item = (line) => {
  const r = readItem(line, products);
  return r.problem ?? [r.product?.id ?? r.name ?? `new: ${r.fresh.name}|${r.fresh.color}`, r.qty, r.price];
};

test('items are matched to the inventory by name and colour, in any order and case', () => {
  assert.deepEqual(item('2 Articulated Dragon Blue'), [1, 2, 25000]);
  assert.deepEqual(item('2x articulated dragons blue'), [1, 2, 25000]);
  assert.deepEqual(item('blue articulated dragon x3'), [1, 3, 25000]);
  assert.deepEqual(item('- 1 Articulated Dragon light blue'), [3, 1, 26000]);
  assert.deepEqual(item('egg planter'), [4, 1, 18000]);
  assert.deepEqual(item('3 pcs Phone stand'), [5, 3, 15000]); // the only colour it comes in
  assert.deepEqual(item('2 Articulated Dragon Blue ₱200'), [1, 2, 20000]); // an agreed price
});

test('unclear items are refused with a reason', () => {
  assert.match(item('2 Articulated Dragon'), /which one\? Blue, Red or Light blue/);
  assert.match(item('Articulated Dragon Blue 2'), /put the quantity first/);
  assert.match(item('0 egg planter'), /at least 1/);
});

test('anything else is a new inventory item, with its price or with the price to set', () => {
  assert.deepEqual(item('2 white samoyed dog 150'), ['new: Samoyed Dog|White', 2, 15000]);
  assert.deepEqual(item('2 pcs fox'), ['new: Fox|', 2, 0]);
  assert.equal(readItem('2 pcs fox', products).unpriced, true);
  assert.equal(readItem('2 white samoyed dog 150', products).unpriced, undefined);
});

test('a line starting with "custom" is a one-off item, even when it sounds like an inventory item', () => {
  assert.deepEqual(item('1 custom Name keychain ANA 80'), ['Name keychain ANA', 1, 8000]);
  assert.deepEqual(item('1 custom egg planter with a name 300'), ['egg planter with a name', 1, 30000]);
  assert.deepEqual(item('2 custom vase'), ['vase', 2, 0]);
});

test('a new item gets its colour and a tidy name from the line', () => {
  assert.deepEqual(newItem('white samoyed dog'), { name: 'Samoyed Dog', color: 'White', color_hex: '#f7f6f2' });
  assert.deepEqual(newItem('pink cat with santa hat'), { name: 'Cat with Santa Hat', color: 'Pink', color_hex: '#ec6fa5' });
  assert.deepEqual(newItem('light blue unicorn'), { name: 'Unicorn', color: 'Light blue', color_hex: '#62b3f2' });
  assert.deepEqual(newItem('lithophane 12x12 cm'), { name: 'Lithophane 12x12 cm', color: '', color_hex: '' });
  assert.deepEqual(newItem('red'), { name: 'Red', color: '', color_hex: '' }); // a colour alone is the name
  assert.deepEqual(item('2 Lithophane 12x12 cm P1,250.50'), ['new: Lithophane 12x12 cm|', 2, 125050]);
});

test('dates are read in the usual ways, and always land on or after today', () => {
  const today = '2026-12-12'; // a Saturday
  assert.equal(readDay('Dec 20', today), '2026-12-20');
  assert.equal(readDay('20 December', today), '2026-12-20');
  assert.equal(readDay('12/20', today), '2026-12-20');
  assert.equal(readDay('1/5', today), '2027-01-05');
  assert.equal(readDay('2027-02-01', today), '2027-02-01');
  assert.equal(readDay('tomorrow', today), '2026-12-13');
  assert.equal(readDay('bukas', today), '2026-12-13');
  assert.equal(readDay('friday', today), '2026-12-18');
  assert.equal(readDay('sat', today), '2026-12-19');
  assert.equal(readDay('Feb 30', today), null);
  assert.equal(readDay('soon', today), null);
});

test('a whole order: details on the first line, then the items', () => {
  const { order } = readOrder('Ana Reyes, 0917-123-4567, Lalamove to 12 Rizal St, due Dec 20, paid 300, gift wrap\n1 Egg Planter; 2 articulated dragon red', products, { today: '2026-12-12' });
  assert.deepEqual(order, {
    customer: 'Ana Reyes', contact: '0917-123-4567', delivery: 'Lalamove to 12 Rizal St', due: '2026-12-20', ordered: '', paid: 30000, note: 'gift wrap',
    items: [
      { product_id: 4, qty: 1, price: 18000, from_stock: true },
      { product_id: 2, qty: 2, price: 25000, from_stock: false },
    ],
  });
  assert.equal(readOrder('\n1 Egg Planter', products, { today: '2026-12-12' }).order.customer, 'Messenger customer');
});

test('an order with no items, or with problems, is not made', () => {
  assert.deepEqual(readOrder('Ana, pickup', products, { today: '2026-12-12' }), { empty: true, details: 'Ana, pickup' });
  assert.deepEqual(readOrder('Ana, due someday\n1 Egg Planter', products, { today: '2026-12-12' }).problems,
    ['"due someday": write the date like Dec 20 or 12/20.']);
  assert.deepEqual(readOrder('Ana, dp 500\n1 Egg Planter', products, { today: '2026-12-12' }).problems,
    ['The amount paid is more than the order total.']);
});

test('a deposit can be more than the total while some prices are still to be set', () => {
  const read = readOrder('Venus Lee, ordered dec 7, due dec 18, dp 695; 1 Egg Planter; 2 white samoyed dog; 2 pcs fox', products, { today: '2026-12-12' });
  assert.deepEqual(read.unpriced, ['Samoyed Dog (White)', 'Fox']);
  assert.equal(read.order.paid, 69500);
  assert.deepEqual(read.order.items.slice(1), [
    { product_id: null, name: 'Samoyed Dog (White)', qty: 2, price: 0, new_product: { name: 'Samoyed Dog', color: 'White', color_hex: '#f7f6f2', price: 0 } },
    { product_id: null, name: 'Fox', qty: 2, price: 0, new_product: { name: 'Fox', color: '', color_hex: '', price: 0 } },
  ]);
});

test('a number at the end is a price only when the quantity comes first', () => {
  assert.match(item('Name keychain 3'), /put the quantity first/);
  assert.deepEqual(item('Name keychain ₱80'), ['new: Name Keychain|', 1, 8000]);
});

test('the order date is read as today or earlier', () => {
  const today = '2026-12-12'; // a Saturday
  const past = (t) => readDay(t, today, { past: true });
  assert.equal(past('Dec 10'), '2026-12-10');
  assert.equal(past('Dec 20'), '2025-12-20');
  assert.equal(past('yesterday'), '2026-12-11');
  assert.equal(past('kahapon'), '2026-12-11');
  assert.equal(past('friday'), '2026-12-11');
  assert.equal(past('saturday'), '2026-12-12');
  assert.equal(past('today'), today);
  assert.equal(past('Feb 29'), null); // neither 2026 nor 2025 has one
  assert.equal(readDay('Feb 29', '2027-12-12'), '2028-02-29');
  const { order } = readOrder('Ana, ordered Dec 10\n1 Egg Planter', products, { today });
  assert.equal(order.ordered, '2026-12-10');
  assert.deepEqual(readOrder('Ana, ordered 2027-01-01\n1 Egg Planter', products, { today }).problems,
    ['"ordered 2027-01-01": write the date like Dec 10 or 12/10, today or earlier.']);
});

test('inventory items get their bulk price, counting the colours of one item together', () => {
  const bulk = [{ min: 5, price: 22000 }];
  const withBulk = products.map((p) => (p.name === 'Articulated Dragon' ? { ...p, bulk_prices: bulk } : p));
  const prices = (text) => readOrder(`Ana\n${text}`, withBulk, { today: '2026-12-12' }).order.items.map((i) => i.price);
  assert.deepEqual(prices('2 articulated dragon blue\n2 articulated dragon red\n1 egg planter'), [25000, 25000, 18000]);
  assert.deepEqual(prices('3 articulated dragon blue\n2 articulated dragon red\n1 egg planter'), [22000, 22000, 18000]);
  assert.deepEqual(prices('3 articulated dragon blue\n2 articulated dragon red ₱240'), [22000, 24000]); // an agreed price stays
});
