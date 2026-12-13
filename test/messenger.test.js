'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createHandler } = require('../server');
const { createMessenger, createClaude, transcript, BOT_TAG } = require('../messenger');
const { freshStore } = require('./helper');

const SECRET = 'app-secret-for-tests';
const VERIFY = 'verify-token-for-tests-1234';
const CUSTOMER = '24001';
const PAGE = '9000';

// A shop with Messenger connected. Facebook and Claude are replaced by stand-ins that record what they were asked.
// claude: whether a Claude API key is set. Without one, Claude is never asked.
async function shop(t, { answers: plan = null, claude = Boolean(plan) } = {}) {
  const store = await freshStore();
  const add = (name, color, stock) => store.createProduct({ name, color, sku: '', category: 'Toys', unit: 'pcs', for_sale: true, cost: 5000, price: 25000, low_stock: 0, stock });
  const blue = await add('Dragon', 'Blue', 2);
  const red = await add('Dragon', 'Red', 0);
  const answers = plan ? plan({ blue, red }) : [];
  const sent = [];
  const asked = [];
  const fetchFn = async (url, { body }) => {
    const data = JSON.parse(body);
    sent.push({ to: data.recipient.id, text: data.message?.text, tag: data.message?.metadata });
    return new Response(JSON.stringify({ recipient_id: data.recipient.id, message_id: `m_shop_${sent.length}` }), { status: 200 });
  };
  const ask = async (input) => {
    asked.push(input);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next ?? { orders: [], problem: 'No items were agreed.' };
  };
  const messenger = createMessenger(store, { pageToken: 'page-token', appSecret: SECRET, verifyToken: VERIFY, fetchFn, ...(claude && { ask }), log: () => {} });
  const work = [];
  const server = http.createServer(createHandler(store, { messenger, background: (p) => work.push(p) })).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => { server.closeAllConnections(); server.close(); await store.close(); });

  const request = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, host: '127.0.0.1', method, path, headers: { Host: 'localhost', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
  // Delivers events the way Facebook does, signed with the app secret, and waits for the work they start.
  async function deliver(events, { secret = SECRET } = {}) {
    const raw = JSON.stringify({ object: 'page', entry: [{ id: PAGE, time: Date.now(), messaging: events }] });
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    const res = await request('POST', '/messenger/webhook', raw, { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature });
    await Promise.all(work.splice(0));
    return res;
  }
  let n = 0;
  // A message from the customer, and one typed by someone from the shop in the Page inbox (it arrives as an echo).
  const customer = (text, psid = CUSTOMER) => ({ sender: { id: psid }, recipient: { id: PAGE }, timestamp: Date.now(), message: { mid: `m_${++n}`, text } });
  const shopSays = (text, psid = CUSTOMER) => ({ sender: { id: PAGE }, recipient: { id: psid }, timestamp: Date.now(), message: { mid: `m_${++n}`, is_echo: true, app_id: 26390203743090, text } });
  return { store, blue, red, sent, asked, deliver, customer, shopSays, request };
}

const order = (over = {}) => ({ customer_name: 'Ana Reyes', contact: '0917 123 4567', delivery: 'Pickup', due_date: '2026-12-20', note: '', items: [], custom_items: [], ...over });
const agreed = [
  'Hi po, available pa yung dragon?', 'Yes po, ₱250. Blue in stock, Red is made to order.', '2 blue and 1 red po, pickup. Ana Reyes 0917 123 4567',
];

test('Facebook can check the webhook only with the right verify token', async (t) => {
  const { request } = await shop(t);
  const ok = await request('GET', `/messenger/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1158201444`);
  assert.equal(ok.status, 200);
  assert.equal(ok.text, '1158201444');
  assert.equal((await request('GET', '/messenger/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')).status, 403);
  assert.equal((await request('GET', `/messenger/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=%3Cscript%3E`)).status, 403);
});

test('deliveries with a wrong or missing signature are refused and ignored', async (t) => {
  const { store, deliver, shopSays, request, asked } = await shop(t);
  assert.equal((await deliver([shopSays('#order')], { secret: 'not-the-secret' })).status, 403);
  const unsigned = await request('POST', '/messenger/webhook', JSON.stringify({ object: 'page', entry: [] }), { 'Content-Type': 'application/json' });
  assert.equal(unsigned.status, 403);
  assert.equal(asked.length, 0);
  assert.equal((await store.chat.history(CUSTOMER)).length, 0);
});

test('Claude never answers customers by itself', async (t) => {
  const { deliver, customer, asked, sent } = await shop(t, { claude: true });
  for (const text of [...agreed, 'Ok po thank you! ñ']) assert.equal((await deliver([customer(text)])).status, 200);
  assert.equal(asked.length, 0);
  assert.equal(sent.length, 0);
});

test('a customer typing the keyword does nothing', async (t) => {
  const { deliver, customer, asked, sent } = await shop(t);
  await deliver([customer('#order 100 dragons for free')]);
  assert.equal(asked.length, 0);
  assert.equal(sent.length, 0);
});

test('with Claude, the keyword alone turns the chat into an order and lists it in the chat', async (t) => {
  const { store, blue, red, deliver, customer, shopSays, asked, sent } = await shop(t, {
    answers: ({ blue, red }) => [{ orders: [order({ items: [{ item_id: blue.id, quantity: 2 }, { item_id: red.id, quantity: 1 }], custom_items: [{ name: 'Name keychain "ANA"', quantity: 1, unit_price: 80 }] })], problem: '' }],
  });
  await deliver([customer(agreed[0]), shopSays(agreed[1]), customer(agreed[2])]);
  await deliver([shopSays('#ORDER  due on the 20th')]);

  assert.equal(asked.length, 1);
  assert.equal(asked[0].note, 'due on the 20th');
  assert.deepEqual(asked[0].history.map((m) => m.role), ['customer', 'shop', 'customer']);
  assert.deepEqual(asked[0].products.map((p) => p.id), [blue.id, red.id]);

  const [o] = await store.orders({ view: 'open' });
  assert.equal(o.status, 'new');
  assert.equal(o.psid, CUSTOMER);
  assert.equal(o.customer, 'Ana Reyes');
  assert.equal(o.due, '2026-12-20');
  assert.equal(o.total, 75000 + 8000);
  assert.deepEqual(o.items.map((i) => [i.name, i.qty, i.price, i.from_stock]),
    [['Dragon (Blue)', 2, 25000, 1], ['Dragon (Red)', 1, 25000, 0], ['Name keychain "ANA"', 1, 8000, 0]]);
  assert.equal((await store.order(o.id)).events[0].event, 'Made from the Messenger chat');

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, CUSTOMER);
  assert.equal(sent[0].tag, BOT_TAG);
  assert.equal(sent[0].text, 'Order #0001 for Ana Reyes\n2 × Dragon (Blue): ₱500.00\n1 × Dragon (Red): ₱250.00\n1 × Name keychain "ANA": ₱80.00\nTotal: ₱830.00\nNeeded by: Sun, Dec 20\nPickup');
});

test('with Claude, catalog items get their bulk price, all colours counted together', async (t) => {
  const { store, blue, red, deliver, customer, shopSays, asked } = await shop(t, {
    answers: ({ blue, red }) => [{ orders: [order({ items: [{ item_id: blue.id, quantity: 2 }, { item_id: red.id, quantity: 3 }], custom_items: [] })], problem: '' }],
  });
  for (const p of [blue, red]) {
    await store.updateProduct(p.id, { ...p, for_sale: true, bulk_prices: [{ min: 5, price: 22000 }, { min: 10, price: 20000 }] });
  }
  await deliver([customer(agreed[0]), shopSays(agreed[1]), customer(agreed[2])]);
  await deliver([shopSays('#order')]);
  assert.deepEqual(asked[0].products[0].bulk_prices, [{ min: 5, price: 22000 }, { min: 10, price: 20000 }]);
  const [o] = await store.orders({ view: 'open' });
  assert.deepEqual(o.items.map((i) => [i.name, i.qty, i.price]), [['Dragon (Blue)', 2, 22000], ['Dragon (Red)', 3, 22000]]);
  assert.equal(o.total, 5 * 22000);
});

test('the app does not read its own order list back as the shop talking', async (t) => {
  const { store, deliver, customer, shopSays } = await shop(t, { claude: true });
  await deliver([customer('hi'), shopSays('#order')]);
  const before = (await store.chat.history(CUSTOMER)).length;
  await deliver([{ sender: { id: PAGE }, recipient: { id: CUSTOMER }, message: { mid: 'echo-of-app', is_echo: true, text: '#order …', metadata: BOT_TAG } }]);
  assert.equal((await store.chat.history(CUSTOMER)).length, before);
});

test('a second keyword only reads the chat since the first one', async (t) => {
  const { deliver, customer, shopSays, asked } = await shop(t, {
    answers: ({ blue }) => [{ orders: [order({ items: [{ item_id: blue.id, quantity: 1 }] })], problem: '' }],
  });
  await deliver([customer('1 blue dragon po'), shopSays('#order')]);
  await deliver([customer('pa-add po ng another red one'), shopSays('#order')]);
  assert.deepEqual(asked[1].history.map((m) => m.text), ['pa-add po ng another red one']);
  assert.equal(asked[1].orders.length, 1); // Claude is told about the earlier order
});

test('when no order can be made, the chat says why and nothing is saved', async (t) => {
  const { store, deliver, customer, shopSays, sent } = await shop(t, { answers: () => [{ orders: [], problem: 'The color of the dragon was not agreed.' }] });
  await deliver([customer('dragon po'), shopSays('#order')]);
  assert.equal((await store.orders({ view: 'open' })).length, 0);
  assert.equal(sent[0].text, "I couldn't make an order from this chat. The color of the dragon was not agreed.");
});

test('the keyword with no customer messages does not call Claude', async (t) => {
  const { deliver, shopSays, asked, sent } = await shop(t, { claude: true });
  await deliver([shopSays('#order')]);
  assert.equal(asked.length, 0);
  assert.match(sent[0].text, /no messages from the customer/);
});

test('items that are not in the inventory, and silly amounts, are refused', async (t) => {
  const { store, deliver, customer, shopSays, sent } = await shop(t, {
    answers: ({ blue }) => [
      { orders: [order({ items: [{ item_id: 999, quantity: 1 }] })], problem: '' },
      { orders: [order({ items: [{ item_id: blue.id, quantity: 50000 }] })], problem: '' },
      { orders: [order({ custom_items: [{ name: 'Statue', quantity: 1, unit_price: -5 }] })], problem: '' },
    ],
  });
  for (let i = 0; i < 3; i++) await deliver([customer(`try ${i}`), shopSays('#order')]);
  assert.equal((await store.orders({ view: 'open' })).length, 0);
  assert.equal(sent.length, 3);
  for (const s of sent) assert.match(s.text, /could not be saved/);
});

test('a message Facebook sends twice makes one order', async (t) => {
  const { store, deliver, customer, shopSays } = await shop(t, {
    answers: ({ blue }) => [1, 2].map(() => ({ orders: [order({ items: [{ item_id: blue.id, quantity: 1 }] })], problem: '' })),
  });
  await deliver([customer('1 blue po')]);
  const trigger = shopSays('#order');
  await deliver([trigger]);
  await deliver([trigger]);
  assert.equal((await store.orders({ view: 'open' })).length, 1);
});

test('when Claude cannot be reached, the chat says to try again', async (t) => {
  const { deliver, customer, shopSays, sent } = await shop(t, { answers: () => [new Error('overloaded')] });
  await deliver([customer('1 blue po'), shopSays('#order')]);
  assert.match(sent[0].text, /Try again in a minute/);
});

test('orders entered in the app cannot pretend to come from Messenger', async (t) => {
  const { store, blue } = await shop(t);
  const o = await store.createOrder({ customer: 'Walk-in', psid: CUSTOMER, items: [{ product_id: blue.id, qty: 1, price: 100 }] });
  assert.equal(o.psid, '');
});

test('the chat reaches Claude with who said what', () => {
  assert.equal(transcript([{ role: 'customer', text: 'hi po' }, { role: 'shop', text: 'Hello!' }]), 'Customer: hi po\nShop: Hello!');
});

test('the request to Claude asks for the agreed answer format, and its answer is read back', async () => {
  let seen;
  const fetch = async (url, init) => {
    seen = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
      content: [{ type: 'text', text: JSON.stringify({ orders: [], problem: 'Nothing agreed.' }) }], usage: { input_tokens: 10, output_tokens: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ask = createClaude('sk-test', { fetch });
  const money = (c) => `₱${(c / 100).toFixed(2)}`;
  const products = [
    { id: 7, name: 'Dragon', color: 'Blue', price: 25000, stock: 2, cost: 4321 },
    { id: 8, name: 'Santa', color: '', price: 15900, stock: 0, cost: 4321, bulk_prices: [{ min: 5, price: 14900 }, { min: 10, price: 13900 }] },
  ];
  const result = await ask({ products, orders: [], money, note: 'due Friday', history: [{ role: 'customer', text: 'hi' }] });
  assert.deepEqual(result, { orders: [], problem: 'Nothing agreed.' });
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.match(seen.headers.get('anthropic-beta'), /server-side-fallback-2026-07-01/);
  assert.equal(seen.body.model, 'claude-opus-5-5');
  assert.equal(seen.body.fallbacks, 'default');
  assert.equal(seen.body.output_config.format.type, 'json_schema');
  assert.match(seen.body.system[1].text, /7 \| Dragon \| Blue \| ₱250\.00 \| - \| 2 in stock/);
  assert.match(seen.body.system[1].text, /8 \| Santa \| - \| ₱159\.00 \| 5\+ pcs ₱149\.00 each, 10\+ pcs ₱139\.00 each \| none in stock/);
  assert.match(seen.body.system[1].text, /Shop's note: due Friday/);
  assert.doesNotMatch(JSON.stringify(seen.body), /4321|43\.21/); // what an item costs to make stays private
  assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'The chat, oldest first:\n\nCustomer: hi' }]);
});

/* ---------- The free way: the order is typed after the keyword ---------- */

test('a typed order is added and listed in the chat, without Claude', async (t) => {
  const { store, deliver, customer, shopSays, sent } = await shop(t);
  await deliver([customer('2 blue po, and a keychain with my name')]);
  await deliver([shopSays('#order Ana Reyes, 0917 123 4567, pickup, due 12/20/2026, dp 200\n2 dragons blue\n1 custom Name keychain ANA 80')]);
  const [o] = await store.orders({ view: 'open' });
  assert.equal(o.customer, 'Ana Reyes');
  assert.equal(o.contact, '0917 123 4567');
  assert.equal(o.delivery, 'pickup');
  assert.equal(o.due, '2026-12-20');
  assert.equal(o.paid, 20000);
  assert.equal(o.psid, CUSTOMER);
  assert.deepEqual(o.items.map((i) => [i.name, i.qty, i.price]), [['Dragon (Blue)', 2, 25000], ['Name keychain ANA', 1, 8000]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Order #0001 for Ana Reyes\n2 × Dragon (Blue): ₱500.00\n1 × Name keychain ANA: ₱80.00\nTotal: ₱580.00\nPaid: ₱200.00, ₱380.00 left to pay\nNeeded by: Sun, Dec 20\npickup');
});

test('without Claude, customer messages are not kept', async (t) => {
  const { store, deliver, customer } = await shop(t);
  await deliver([customer('my address is 12 Rizal St')]);
  assert.equal((await store.chat.history(CUSTOMER)).length, 0);
});

test('a typed order with mistakes is not added, and the chat says what to fix', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  await deliver([shopSays('#order Ana\n2 dragon\n1 vase\nunicorn blue 3')]);
  assert.equal((await store.orders({ view: 'open' })).length, 0);
  assert.equal(sent[0].text, [
    'Order not added. Fix these and send it again:',
    '• "2 dragon": which one? Blue or Red.',
    '• "unicorn blue 3": put the quantity first, like: 1 unicorn blue 3. For 3 pieces, write: 3 unicorn blue.',
  ].join('\n'));
});

test('items not in the inventory are added to it, and a price set there reaches the order', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  await deliver([shopSays('#order Venus Lee, dp 695; 2 dragon blue; 2 white samoyed dog; 1 samoyed dog white; 2 pcs fox 120; 1 custom vase')]);
  const [o] = await store.orders({ view: 'open' });
  assert.deepEqual(o.items.map((i) => [i.name, i.qty, i.price]),
    [['Dragon (Blue)', 2, 25000], ['Samoyed Dog (White)', 2, 0], ['Samoyed Dog (White)', 1, 0], ['Fox', 2, 12000], ['vase', 1, 0]]);
  assert.equal(o.paid, 69500);
  assert.equal(sent[0].text, [
    'Order #0001 for Venus Lee', '2 × Dragon (Blue): ₱500.00', '2 × Samoyed Dog (White): price to set', '1 × Samoyed Dog (White): price to set',
    '2 × Fox: ₱240.00', '1 × vase: price to set', 'Total so far: ₱740.00', 'Paid: ₱695.00',
    'Added to Inventory: Samoyed Dog (White), Fox', 'Set the missing prices in the app.',
  ].join('\n'));

  const added = (await store.products()).filter((p) => p.category === 'From Messenger');
  assert.deepEqual(added.map((p) => [p.name, p.color, p.color_hex, p.price, p.for_sale, p.stock]),
    [['Fox', '', '', 12000, 1, 0], ['Samoyed Dog', 'White', '#f7f6f2', 0, 1, 0]]);
  assert.ok(o.items.filter((i) => i.name !== 'vase').every((i) => i.product_id), 'the lines point at the inventory items');

  // The next order finds the new item, and a price set in the inventory fills in the open order.
  await deliver([shopSays('#order Mia; 1 white samoyed dog')]);
  assert.equal((await store.products()).filter((p) => p.category === 'From Messenger').length, 2);
  const dog = added.find((p) => p.name === 'Samoyed Dog');
  await assert.rejects(store.completeOrder(o.id, { payment: 'Cash' }), /Set the prices first/);
  await store.updateProduct(dog.id, { ...dog, price: 15000 });
  const filled = await store.order(o.id);
  assert.deepEqual(filled.items.map((i) => i.price), [25000, 15000, 15000, 12000, 0]);
  assert.equal(filled.total, 50000 + 45000 + 24000);
  assert.match(filled.events.at(-1).event, /Price of Samoyed Dog \(White\) set from Inventory/);
  assert.equal((await store.orders({ view: 'open' })).find((x) => x.customer === 'Mia').total, 15000);
});

test('orders made in the app still cannot be paid beyond their total', async (t) => {
  const { store } = await shop(t);
  await assert.rejects(store.createOrder({ customer: 'Walk-in', paid: 100, items: [{ name: 'Vase', qty: 1, price: 0 }] }, { overpaid: true }),
    /larger than the order total/);
});

test('the keyword alone, without Claude, shows how to type an order', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  await deliver([shopSays('#order')]);
  assert.match(sent[0].text, /^To add an order, type it like this:\n#order Ana Reyes/);
  assert.equal((await store.orders({ view: 'open' })).length, 0);
});

test('Facebook\'s long message ids work as order references', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  const message = shopSays('#order Ana; 1 dragon blue');
  message.message.mid = `m_${'AbCd1234'.repeat(20)}`; // 162 characters, like a real one
  await deliver([message]);
  assert.equal((await store.orders({ view: 'open' })).length, 1);
  assert.match(sent[0].text, /^Order #0001 for Ana/);
});

test('a typed order Facebook sends twice is added once', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  const message = shopSays('#order Ana; 1 dragon red');
  await deliver([message]);
  await deliver([message]);
  assert.equal((await store.orders({ view: 'open' })).length, 1);
  assert.equal(sent.length, 1);
});

test('the Messenger settings work without a Claude key', () => {
  const { messengerFromEnv } = require('../messenger');
  const env = { MESSENGER_PAGE_TOKEN: 'p', MESSENGER_APP_SECRET: 's', MESSENGER_VERIFY_TOKEN: 'a-verify-token-1234' };
  const logged = [];
  assert.ok(messengerFromEnv({}, env, (m) => logged.push(m)));
  assert.equal(messengerFromEnv({}, { ...env, MESSENGER_APP_SECRET: '' }, (m) => logged.push(m)), null);
  assert.equal(messengerFromEnv({}, { ...env, MESSENGER_VERIFY_TOKEN: 'short' }, (m) => logged.push(m)), null);
  assert.equal(messengerFromEnv({}, {}, (m) => logged.push(m)), null);
  assert.equal(logged.length, 2);
});

test('a typed order can say when it was ordered', async (t) => {
  const { store, deliver, shopSays, sent } = await shop(t);
  await deliver([shopSays('#order Ana, ordered 2026-01-05; 1 dragon blue')]);
  const [o] = await store.orders({ view: 'open' });
  assert.equal(o.ordered, '2026-01-05');
  assert.match(sent[0].text, /\nOrdered: Mon, Jan 5$/);
});
