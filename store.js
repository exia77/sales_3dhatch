'use strict';
// All the rules for items, stock and sales live here.
// Money is stored as whole centavos/cents so totals never pick up rounding errors.
const { openFile, addColumns } = require('./db');
const { createAuth } = require('./auth');
const { AppError } = require('./errors');
const { tiers, unitPrice, piecesOf } = require('./public/pricing');
const { addPriceLists } = require('./price-lists');

const DEFAULT_SETTINGS = {
  shopName: '3DHatch',
  currency: 'PHP',
  paymentMethods: 'Cash, GCash, Bank transfer, Card',
  receiptNote: 'Thank you for your order!',
};
const CURRENCIES = ['PHP', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD'];
const MAX_INT = 1_000_000_000;

// Online servers run on UTC, so the shop's time zone decides which day a sale belongs to.
// On your own computer SHOP_TIMEZONE is not set, and the computer's time zone is used.
const timeZone = () => process.env.SHOP_TIMEZONE || undefined;
const localDay = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: timeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const localTime = (date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: timeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);

function text(value, label, { max = 200, required = false } = {}) {
  const s = value == null ? '' : String(value).trim();
  if (required && !s) throw new AppError(400, `${label} is required.`);
  if (s.length > max) throw new AppError(400, `${label} is too long (max ${max} characters).`);
  return s;
}

function int(value, label, { min = 0, max = MAX_INT } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AppError(400, `${label} must be a whole number of at least ${min}.`);
  }
  return value;
}

function money(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_INT) {
    throw new AppError(400, `${label} must be a valid amount of zero or more.`);
  }
  return value;
}

function day(value, label) {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new AppError(400, `${label} is not a valid date.`);
  return value;
}

const SCHEMA = `
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      sku TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      unit TEXT NOT NULL DEFAULT 'pcs',
      for_sale INTEGER NOT NULL DEFAULT 1,
      cost INTEGER NOT NULL DEFAULT 0,
      price INTEGER NOT NULL DEFAULT 0,
      stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
      low_stock INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS products_sku
      ON products (sku COLLATE NOCASE) WHERE sku <> '' AND archived = 0;
    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT UNIQUE,
      created_at TEXT NOT NULL,
      day TEXT NOT NULL,
      customer TEXT NOT NULL DEFAULT '',
      payment TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      subtotal INTEGER NOT NULL,
      discount INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL,
      cost INTEGER NOT NULL,
      voided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS sales_day ON sales (day);
    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY,
      sale_id INTEGER NOT NULL REFERENCES sales(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      name TEXT NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0),
      price INTEGER NOT NULL,
      cost INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sale_items_sale ON sale_items (sale_id);
    CREATE TABLE IF NOT EXISTS movements (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id),
      created_at TEXT NOT NULL,
      change INTEGER NOT NULL,
      balance INTEGER NOT NULL,
      reason TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      sale_id INTEGER REFERENCES sales(id)
    );
    CREATE INDEX IF NOT EXISTS movements_product ON movements (product_id);
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT UNIQUE,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      customer TEXT NOT NULL,
      contact TEXT NOT NULL DEFAULT '',
      due TEXT NOT NULL DEFAULT '',
      delivery TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      discount INTEGER NOT NULL DEFAULT 0,
      paid INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL,
      sale_id INTEGER REFERENCES sales(id)
    );
    CREATE INDEX IF NOT EXISTS orders_status ON orders (status);
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      product_id INTEGER REFERENCES products(id),
      name TEXT NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0),
      price INTEGER NOT NULL,
      cost INTEGER NOT NULL DEFAULT 0,
      from_stock INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS order_items_order ON order_items (order_id);
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      created_at TEXT NOT NULL,
      event TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Facebook Messenger: what each customer and the shop said, newest last. mid is Messenger's message id.
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY,
      psid TEXT NOT NULL,
      mid TEXT UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('customer', 'shop')),
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_messages_psid ON chat_messages (psid, id);
    CREATE TABLE IF NOT EXISTS chat_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
    -- Order requests sent with the shop's Google Form, waiting for the shop to approve or reject them.
    -- ref is the form's response id. mailed is the last email the customer was sent: '', received or decided.
    CREATE TABLE IF NOT EXISTS form_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL UNIQUE,
      submitted_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      customer TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      items TEXT NOT NULL,
      delivery TEXT NOT NULL DEFAULT '',
      due TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      order_id INTEGER REFERENCES orders(id),
      decided_at TEXT NOT NULL DEFAULT '',
      mailed TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS form_requests_status ON form_requests (status);
`;
// In an order that keeps every reference valid while copying.
const RECORD_TABLES = ['settings', 'products', 'sales', 'sale_items', 'orders', 'order_items', 'order_events', 'movements', 'form_requests'];

const OPEN = ['new', 'printing', 'ready'];
const EVENTS = { new: 'Moved to New', printing: 'Printing started', ready: 'Ready', cancelled: 'Cancelled' };
const CHAT_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_PENDING_REQUESTS = 300;

// The name copied into orders and sales, so items that differ only in colour can be told apart later.
const itemName = (p) => (p.color ? `${p.name} (${p.color})` : p.name);

async function prepare(db) {
  await db.script(SCHEMA);
  // Marks the one hidden product that one-off order items are sold under.
  await addColumns(db, 'products', {
    custom: 'INTEGER NOT NULL DEFAULT 0',
    // A colour name such as "Red", and the shade shown beside it ('' when none).
    color: "TEXT NOT NULL DEFAULT ''",
    color_hex: "TEXT NOT NULL DEFAULT ''",
    // Lower prices for more pieces, as JSON: [{ "min": 5, "price": 13900 }] ('' when none).
    bulk_prices: "TEXT NOT NULL DEFAULT ''",
  });
  // The Messenger customer an order was made for.
  await addColumns(db, 'orders', { psid: "TEXT NOT NULL DEFAULT ''" });
  // The day the customer ordered (YYYY-MM-DD), which the owner can change. created_at stays the moment it was added.
  if (await addColumns(db, 'orders', { ordered: "TEXT NOT NULL DEFAULT ''" })) {
    for (const o of await db.all("SELECT id, created_at FROM orders WHERE ordered = ''")) {
      await db.run('UPDATE orders SET ordered = ? WHERE id = ?', localDay(new Date(o.created_at)), o.id);
    }
  }
}

async function openStore(db, { now = () => new Date() } = {}) {
  await prepare(db);
  // The bulk prices from the shop's price lists, added once to the matching items. Not in prepare: backups use it too.
  await addPriceLists(db);
  const auth = await createAuth(db, { now });

  async function tx(fn) {
    try {
      return await db.tx(fn);
    } catch (err) {
      if (/UNIQUE constraint failed.*(sku|products_sku)/.test(err.message)) {
        throw new AppError(409, 'Another item already uses that SKU.');
      }
      throw err;
    }
  }

  async function product(q, id) {
    const row = await q.get('SELECT * FROM products WHERE id = ?', id);
    if (!row || row.custom) throw new AppError(404, 'That item no longer exists.');
    return withTiers(row);
  }

  async function move(q, productId, change, reason, { note = '', saleId = null } = {}) {
    const { stock } = await q.get('UPDATE products SET stock = stock + ? WHERE id = ? RETURNING stock', change, productId);
    await q.run(
      `INSERT INTO movements (product_id, created_at, change, balance, reason, note, sale_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      productId, now().toISOString(), change, stock, reason, note, saleId,
    );
  }

  function productFields(input) {
    const forSale = input.for_sale ? 1 : 0;
    return [
      text(input.name, 'Name', { required: true }),
      text(input.sku, 'SKU', { max: 60 }),
      text(input.category, 'Category', { max: 60 }),
      text(input.unit, 'Unit', { max: 20 }) || 'pcs',
      forSale,
      money(input.cost, 'Cost'),
      forSale ? money(input.price, 'Price') : 0,
      int(input.low_stock, 'Low-stock level'),
      ...colorFields(input),
      forSale ? bulkFields(input.bulk_prices ?? [], money(input.price, 'Price')) : '',
    ];
  }

  // Each bulk price is for a number of pieces or more, and more pieces never cost more each.
  function bulkFields(list, price) {
    if (!Array.isArray(list)) throw new AppError(400, 'Enter the bulk prices again.');
    if (list.length > 10) throw new AppError(400, 'An item can have up to 10 bulk prices.');
    const out = list.map((t) => ({
      min: int(t?.min, 'The number of pieces for a bulk price', { min: 2 }),
      price: money(t?.price, 'A bulk price'),
    })).sort((a, b) => a.min - b.min);
    let before = price;
    for (const t of out) {
      if (out.filter((x) => x.min === t.min).length > 1) throw new AppError(400, `There are two bulk prices for ${t.min} pieces.`);
      if (!t.price) throw new AppError(400, `Enter the price for ${t.min}+ pieces.`);
      if (before && t.price > before) throw new AppError(400, `The price for ${t.min}+ pieces is higher than for fewer pieces.`);
      before = t.price;
    }
    return out.length ? JSON.stringify(out) : '';
  }

  function colorFields(input) {
    const color = text(input.color, 'Color', { max: 40 });
    const hex = text(input.color_hex, 'Color shade', { max: 7 }).toLowerCase();
    if (hex && !/^#[0-9a-f]{6}$/.test(hex)) throw new AppError(400, 'Choose the color shade again.');
    return [color, color ? hex : ''];
  }

  async function settings() {
    // Only the shop's own settings: the table also keeps notes for the app, such as that the price lists were added.
    const saved = Object.fromEntries((await db.all('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));
    return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => [key, saved[key] ?? value]));
  }

  async function sale(q, id) {
    const row = await q.get('SELECT * FROM sales WHERE id = ?', id);
    if (!row) throw new AppError(404, 'That sale does not exist.');
    return { ...row, items: await q.all('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id', id) };
  }

  // Writes a sale whose lines were already checked. A printed line never was in stock, so it is added and then sold.
  async function recordSale(q, { ref, customer, payment, note, discount, lines }) {
    const subtotal = lines.reduce((sum, l) => sum + l.price * l.qty, 0);
    const cost = lines.reduce((sum, l) => sum + l.cost * l.qty, 0);
    const at = now();
    const { id: saleId } = await q.run(
      `INSERT INTO sales (ref, created_at, day, customer, payment, note, subtotal, discount, total, cost)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ref, at.toISOString(), localDay(at), customer, payment, note, subtotal, discount, subtotal - discount, cost,
    );
    for (const l of lines) {
      await q.run('INSERT INTO sale_items (sale_id, product_id, name, qty, price, cost) VALUES (?, ?, ?, ?, ?, ?)',
        saleId, l.product_id, l.name, l.qty, l.price, l.cost);
      if (l.custom) continue;
      if (l.printed) await move(q, l.product_id, l.qty, 'Printed for an order', { saleId });
      await move(q, l.product_id, -l.qty, 'Sale', { saleId });
    }
    return saleId;
  }

  // Items as the app shows them: their bulk prices as a list, not the JSON text kept in the database.
  const withTiers = (row) => ({ ...row, bulk_prices: tiers(row) });

  const logEvent = (q, orderId, event) =>
    q.run('INSERT INTO order_events (order_id, created_at, event) VALUES (?, ?, ?)', orderId, now().toISOString(), event);

  async function order(q, id) {
    const row = await q.get('SELECT * FROM orders WHERE id = ?', id);
    if (!row) throw new AppError(404, 'That order does not exist.');
    return {
      ...row,
      items: await q.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', id),
      events: await q.all('SELECT * FROM order_events WHERE order_id = ? ORDER BY id', id),
    };
  }

  // One-off items are sold under a single hidden product, so sales and reports need no special cases.
  async function customProductId(q) {
    const found = await q.get('SELECT id FROM products WHERE custom = 1');
    return found?.id ?? (await q.run(
      "INSERT INTO products (name, category, for_sale, archived, custom, created_at) VALUES ('Custom items', 'Custom', 0, 1, 1, ?)",
      now().toISOString())).id;
  }

  // Empty means "leave it": today for a new order, unchanged for an edit.
  function orderDay(value) {
    const ordered = day(text(value, 'Order date'), 'Order date') ?? '';
    if (ordered > localDay(now())) throw new AppError(400, 'The order date cannot be in the future.');
    return ordered;
  }

  // From Messenger only: overpaid allows a deposit larger than the total while some items still have no price,
  // and addProducts keeps each item's new_product, to add it to the inventory.
  function orderFields(input, { overpaid = false, addProducts = false } = {}) {
    if (!Array.isArray(input.items) || !input.items.length) throw new AppError(400, 'Add at least one item to the order.');
    if (input.items.length > 100) throw new AppError(400, 'That is too many items for one order.');
    const items = input.items.map((item) => {
      const custom = item?.product_id == null;
      return {
        product_id: custom ? null : int(item.product_id, 'Item', { min: 1 }),
        name: custom ? text(item?.name, 'Custom item name', { required: true }) : '',
        qty: int(item.qty, 'Quantity', { min: 1 }),
        price: money(item.price, 'Price'),
        cost: custom ? money(item.cost ?? 0, 'Cost') : 0,
        from_stock: !custom && item.from_stock ? 1 : 0,
        new_product: custom && addProducts && item.new_product ? {
          name: text(item.new_product.name, 'Name', { required: true }),
          color: colorFields(item.new_product)[0],
          color_hex: colorFields(item.new_product)[1],
        } : null,
      };
    });
    const discount = money(input.discount ?? 0, 'Discount');
    const total = items.reduce((sum, i) => sum + i.price * i.qty, 0) - discount;
    if (total < 0) throw new AppError(400, 'The discount is larger than the order.');
    const paid = money(input.paid ?? 0, 'Amount paid');
    const unpriced = items.some((i) => i.price === 0);
    if (paid > total && !(overpaid && unpriced)) {
      throw new AppError(400, `The amount paid is larger than the order total.${unpriced ? ' Set the prices of the items first.' : ''}`);
    }
    return {
      items,
      fields: {
        customer: text(input.customer, 'Customer', { required: true, max: 120 }),
        contact: text(input.contact, 'Contact', { max: 120 }),
        due: day(text(input.due, 'Due date'), 'Due date') ?? '',
        ordered: orderDay(input.ordered),
        delivery: text(input.delivery, 'Delivery'),
        note: text(input.note, 'Note', { max: 1000 }),
        discount, paid, total,
      },
    };
  }

  // Adds an order whose fields were already checked. An order with the same ref is returned instead of added again.
  async function insertOrder(q, { ref, psid = '', fields, items, event }) {
    const existing = ref && await q.get('SELECT id FROM orders WHERE ref = ?', ref);
    if (existing) return order(q, existing.id);
    fields.ordered ||= localDay(now());
    const columns = ['ref', 'created_at', 'status', 'psid', ...Object.keys(fields)];
    const { id } = await q.run(`INSERT INTO orders (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      ref, now().toISOString(), 'new', psid, ...Object.values(fields));
    const added = await addNewProducts(q, items);
    await saveOrderItems(q, id, items);
    await logEvent(q, id, event);
    return { ...(await order(q, id)), added };
  }

  async function pendingRequest(q, id) {
    const r = await q.get('SELECT * FROM form_requests WHERE id = ?', id);
    if (!r) throw new AppError(404, 'That request no longer exists.');
    if (r.status !== 'pending') throw new AppError(409, `This request was already ${r.status}.`);
    return r;
  }

  // When an item that had no price gets one, open orders that have it at no price get that price too.
  async function fillPrice(q, p) {
    const marks = OPEN.map(() => '?').join(', ');
    const rows = await q.all(
      `SELECT DISTINCT o.id FROM orders o JOIN order_items i ON i.order_id = o.id
       WHERE i.product_id = ? AND i.price = 0 AND o.status IN (${marks})`, p.id, ...OPEN);
    for (const { id } of rows) {
      // At its bulk price, counting the pieces of the same design in the order.
      const lines = await q.all('SELECT i.qty, x.name FROM order_items i JOIN products x ON x.id = i.product_id WHERE i.order_id = ?', id);
      const pieces = piecesOf(lines.map((l) => ({ product: l, qty: l.qty })));
      await q.run('UPDATE order_items SET price = ? WHERE order_id = ? AND product_id = ? AND price = 0', unitPrice(p, pieces(p)), id, p.id);
      await q.run('UPDATE orders SET total = (SELECT SUM(qty * price) FROM order_items WHERE order_id = ?) - discount WHERE id = ?', id, id);
      await logEvent(q, id, `Price of ${itemName(p)} set from Inventory`);
    }
  }

  // Adds the items an order named that are not in the inventory yet, once each, and points the order's lines at them.
  async function addNewProducts(q, items) {
    const made = new Map();
    for (const i of items) {
      if (!i.new_product) continue;
      const { name, color, color_hex } = i.new_product;
      const key = `${name}\n${color}`.toLowerCase();
      if (!made.has(key)) {
        const { id } = await q.run(
          `INSERT INTO products (name, sku, category, unit, for_sale, cost, price, low_stock, color, color_hex, created_at)
           VALUES (?, '', 'From Messenger', 'pcs', 1, 0, ?, 0, ?, ?, ?)`,
          name, i.price, color, color_hex, now().toISOString(),
        );
        made.set(key, { id, name: itemName({ name, color }) });
      }
      i.product_id = made.get(key).id;
      i.from_stock = 0;
    }
    return [...made.values()].map((p) => p.name);
  }

  // known: products already on the order, which stay valid even if they were removed from the shop since.
  async function saveOrderItems(q, orderId, items, known = new Set()) {
    const ids = [...new Set(items.filter((i) => i.product_id).map((i) => i.product_id))];
    const found = ids.length ? await q.all(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(', ')})`, ...ids) : [];
    const products = new Map(found.map((p) => [p.id, p]));
    for (const i of items) {
      const p = products.get(i.product_id);
      if (i.product_id && !known.has(i.product_id) && (!p || p.archived || !p.for_sale)) {
        throw new AppError(409, p && !p.custom ? `${p.name} is not for sale.` : 'That item no longer exists.');
      }
      await q.run('INSERT INTO order_items (order_id, product_id, name, qty, price, cost, from_stock) VALUES (?, ?, ?, ?, ?, ?, ?)',
        orderId, i.product_id, p ? itemName(p) : i.name, i.qty, i.price, i.cost, i.from_stock);
    }
  }

  const mustBeOpen = (current) => {
    if (!OPEN.includes(current.status)) throw new AppError(409, `This order is already ${current.status === 'done' ? 'completed' : 'cancelled'}.`);
  };

  const time = () => now().getTime();

  // Messenger conversations. Kept apart from the shop records, and left out of backups.
  const chat = {
    // Returns false if this message was already saved, because Messenger sends some events more than once.
    async save(psid, { mid = null, role, text: body, at = time() }) {
      const { changes } = await db.run('INSERT INTO chat_messages (psid, mid, role, text, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (mid) DO NOTHING',
        psid, mid, role, body, at);
      return changes > 0;
    },
    // The latest messages, oldest first.
    async history(psid, limit = 60) {
      const rows = await db.all('SELECT id, role, text, created_at FROM chat_messages WHERE psid = ? ORDER BY id DESC LIMIT ?', psid, limit);
      return rows.reverse();
    },
    // Counts one use of an allowance, and says whether it is still within max.
    async allow(key, max, ms) {
      const t = time();
      const { count } = await db.get(
        `INSERT INTO chat_limits (key, count, expires) VALUES (?, 1, ?)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN expires <= ? THEN 1 ELSE count + 1 END,
           expires = CASE WHEN expires <= ? THEN excluded.expires ELSE expires END
         RETURNING count`, key, t + ms, t, t);
      return count <= max;
    },
    ordersOf: async (psid) => (await db.all('SELECT id FROM orders WHERE psid = ? ORDER BY id DESC LIMIT 5', psid))
      .map((r) => r.id),
    async tidy() {
      await db.run('DELETE FROM chat_messages WHERE created_at < ?', time() - CHAT_KEEP_MS);
      await db.run('DELETE FROM chat_limits WHERE expires <= ?', time());
    },
  };

  return {
    auth,
    chat,
    settings,
    sale: (id) => sale(db, id),
    close: () => db.close(),

    // Writes the records to a new SQLite file. The login is left out, because backups get stored in other places.
    async backupTo(file) {
      const tables = await db.tx(async (q) => {
        const copied = [];
        for (const table of RECORD_TABLES) copied.push([table, await q.all(`SELECT * FROM ${table}`)]);
        return copied;
      });
      const copy = openFile(file);
      try {
        await prepare(copy);
        await copy.tx(async (q) => {
          for (const [table, rows] of tables) {
            for (const row of rows) {
              const columns = Object.keys(row);
              await q.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row));
            }
          }
        });
      } finally {
        await copy.close();
      }
    },

    async saveSettings(input) {
      const methods = text(input.paymentMethods, 'Payment methods', { required: true, max: 300 })
        .split(',').map((m) => m.trim()).filter(Boolean);
      if (!methods.length) throw new AppError(400, 'Add at least one payment method.');
      if (!CURRENCIES.includes(input.currency)) throw new AppError(400, 'Choose a currency from the list.');
      const next = {
        shopName: text(input.shopName, 'Shop name', { required: true, max: 80 }),
        currency: input.currency,
        paymentMethods: [...new Set(methods)].join(', '),
        receiptNote: text(input.receiptNote, 'Receipt message', { max: 300 }),
      };
      await tx(async (q) => {
        for (const [key, value] of Object.entries(next)) {
          await q.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
        }
      });
      return settings();
    },

    products: async () => (await db.all('SELECT * FROM products ORDER BY name COLLATE NOCASE')).map(withTiers),

    async createProduct(input) {
      const fields = productFields(input);
      const opening = int(input.stock ?? 0, 'Opening stock');
      return tx(async (q) => {
        const { id } = await q.run(
          `INSERT INTO products (name, sku, category, unit, for_sale, cost, price, low_stock, color, color_hex, bulk_prices, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...fields, now().toISOString(),
        );
        if (opening) await move(q, id, opening, 'Opening stock');
        return product(q, id);
      });
    },

    async updateProduct(id, input) {
      const fields = productFields(input);
      return tx(async (q) => {
        const before = await product(q, id);
        await q.run(
          `UPDATE products SET name = ?, sku = ?, category = ?, unit = ?, for_sale = ?, cost = ?, price = ?, low_stock = ?,
             color = ?, color_hex = ?, bulk_prices = ?
           WHERE id = ?`,
          ...fields, id,
        );
        const after = await product(q, id);
        if (!before.price && after.price) await fillPrice(q, after);
        return after;
      });
    },

    setArchived: (id, archived) => tx(async (q) => {
      await product(q, id);
      await q.run('UPDATE products SET archived = ? WHERE id = ?', archived ? 1 : 0, id);
      return product(q, id);
    }),

    async changeStock(id, input) {
      const note = text(input.note, 'Note');
      return tx(async (q) => {
        const current = await product(q, id);
        if (input.mode === 'add') {
          await move(q, id, int(input.qty, 'Quantity', { min: 1 }), 'Restock', { note });
        } else if (input.mode === 'remove') {
          const qty = int(input.qty, 'Quantity', { min: 1 });
          if (qty > current.stock) throw new AppError(409, `Only ${current.stock} ${current.unit} in stock.`);
          await move(q, id, -qty, 'Used or damaged', { note });
        } else if (input.mode === 'count') {
          const counted = int(input.qty, 'Counted stock');
          if (counted !== current.stock) await move(q, id, counted - current.stock, 'Stock count', { note });
        } else {
          throw new AppError(400, 'Choose how to change the stock.');
        }
        return product(q, id);
      });
    },

    async movements(id) {
      await product(db, id);
      return db.all('SELECT * FROM movements WHERE product_id = ? ORDER BY id DESC LIMIT 100', id);
    },

    async createSale(input) {
      const ref = text(input.ref, 'Reference', { max: 80 }) || null;
      const customer = text(input.customer, 'Customer', { max: 120 });
      const note = text(input.note, 'Note');
      const payment = text(input.payment, 'Payment method', { required: true, max: 60 });
      const discount = money(input.discount ?? 0, 'Discount');
      if (!Array.isArray(input.items) || !input.items.length) throw new AppError(400, 'Add at least one item to the sale.');
      if (input.items.length > 200) throw new AppError(400, 'That is too many items for one sale.');

      const wanted = new Map();
      for (const item of input.items) {
        const qty = int(item?.qty, 'Quantity', { min: 1 });
        const productId = int(item.product_id, 'Item', { min: 1 });
        wanted.set(productId, (wanted.get(productId) ?? 0) + qty);
      }

      return tx(async (q) => {
        // A repeated click or retry sends the same ref: return the sale already recorded.
        const existing = ref && await q.get('SELECT id FROM sales WHERE ref = ?', ref);
        if (existing) return sale(q, existing.id);

        const ids = [...wanted.keys()];
        const found = new Map((await q.all(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(', ')})`, ...ids)).map((p) => [p.id, p]));
        const lines = [...wanted].map(([id, qty]) => {
          const p = found.get(id);
          if (!p) throw new AppError(404, 'That item no longer exists.');
          if (p.archived || !p.for_sale) throw new AppError(409, `${p.name} is not for sale.`);
          if (p.stock < qty) throw new AppError(409, `Only ${p.stock} ${p.unit} of ${p.name} left in stock.`);
          return { p, qty };
        });
        const pieces = piecesOf(lines.map(({ p, qty }) => ({ product: p, qty })));
        for (const line of lines) line.price = unitPrice(line.p, pieces(line.p));
        const total = lines.reduce((sum, { price, qty }) => sum + price * qty, 0) - discount;
        if (total < 0) throw new AppError(400, 'The discount is larger than the sale.');
        if (input.expected_total !== undefined && input.expected_total !== total) {
          throw new AppError(409, 'A price changed since you started this sale. Check the new total and try again.');
        }
        const saleId = await recordSale(q, {
          ref, customer, payment, note, discount,
          lines: lines.map(({ p, qty, price }) => ({ product_id: p.id, name: itemName(p), qty, price, cost: p.cost })),
        });
        return sale(q, saleId);
      });
    },

    voidSale: (id) => tx(async (q) => {
      const current = await sale(q, id);
      if (current.voided_at) throw new AppError(409, 'That sale is already voided.');
      await q.run('UPDATE sales SET voided_at = ? WHERE id = ?', now().toISOString(), id);
      const custom = await q.get('SELECT id FROM products WHERE custom = 1');
      for (const item of current.items) {
        if (item.product_id !== custom?.id) await move(q, item.product_id, item.qty, 'Voided sale', { saleId: id });
      }
      // An order goes back to Ready. Its items are in stock now, so completing it again takes them from there.
      const order = await q.get('SELECT id FROM orders WHERE sale_id = ?', id);
      if (order) {
        await q.run("UPDATE orders SET status = 'ready', sale_id = NULL WHERE id = ?", order.id);
        await q.run('UPDATE order_items SET from_stock = 1 WHERE order_id = ? AND product_id IS NOT NULL', order.id);
        await logEvent(q, order.id, 'Sale voided, back to Ready');
      }
      return sale(q, id);
    }),

    // view: open (soonest due first), done or cancelled (newest first).
    async orders({ view = 'open', q: searchText } = {}) {
      const statuses = { open: OPEN, done: ['done'], cancelled: ['cancelled'] }[view];
      if (!statuses) throw new AppError(400, 'Choose which orders to show.');
      let filter = `o.status IN (${statuses.map(() => '?').join(', ')})`;
      const args = [...statuses];
      const search = text(searchText, 'Search');
      if (search) {
        filter += ` AND (instr(lower(o.customer), lower(?)) OR instr(lower(o.contact), lower(?)) OR instr(lower(o.delivery), lower(?)) OR o.id = ?
          OR EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id AND instr(lower(x.name), lower(?))))`;
        args.push(search, search, search, /^#?\d{1,9}$/.test(search) ? Number(search.replace('#', '')) : -1, search);
      }
      const sort = view === 'open' ? "o.due = '', o.due, o.id" : 'o.id DESC';
      const rows = await db.all(`SELECT o.* FROM orders o WHERE ${filter} ORDER BY ${sort} LIMIT 500`, ...args);
      const items = await db.all(`SELECT i.* FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${filter} ORDER BY i.id`, ...args);
      const byOrder = Map.groupBy(items, (i) => i.order_id);
      return rows.map((r) => ({ ...r, items: byOrder.get(r.id) ?? [] }));
    },

    order: (id) => order(db, id),

    // psid: the order was made from the shop's Messenger chat with this customer.
    // Returns the order, with added: the names of items it added to the inventory.
    async createOrder(input, { psid = '', overpaid = false } = {}) {
      const ref = text(input.ref, 'Reference', { max: 500 }) || null; // Messenger's message ids are long
      const { items, fields } = orderFields(input, { overpaid: Boolean(psid) && overpaid, addProducts: Boolean(psid) });
      return tx((q) => insertOrder(q, { ref, psid, fields, items, event: psid ? 'Made from the Messenger chat' : 'Order created' }));
    },

    // Order requests from the Google Form. Returns how many were new: the form sends each one again until it is here.
    async addRequests(list) {
      return tx(async (q) => {
        let added = 0;
        for (const r of list) {
          const { pending } = await q.get("SELECT COUNT(*) AS pending FROM form_requests WHERE status = 'pending'");
          if (pending >= MAX_PENDING_REQUESTS) throw new AppError(429, `There are already ${MAX_PENDING_REQUESTS} requests waiting. Approve or reject some first.`);
          const { changes } = await q.run(
            `INSERT INTO form_requests (ref, submitted_at, customer, phone, email, items, delivery, due, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ref) DO NOTHING`,
            r.ref, r.submitted_at, r.customer, r.phone, r.email, r.items, r.delivery, r.due, r.note);
          added += changes;
        }
        return added;
      });
    },

    // Requests waiting for the shop, oldest first. day: the shop's day it was sent, which becomes the order date.
    requests: async () => (await db.all("SELECT * FROM form_requests WHERE status = 'pending' ORDER BY id"))
      .map((r) => ({ ...r, day: localDay(new Date(r.submitted_at)) })),

    // Saves the order the shop made from a request. Both happen, or neither.
    async approveRequest(id, input) {
      const { items, fields } = orderFields(input);
      return tx(async (q) => {
        const r = await pendingRequest(q, id);
        const o = await insertOrder(q, { ref: `form:${r.ref}`, fields, items, event: 'Approved from the order form' });
        await q.run("UPDATE form_requests SET status = 'approved', order_id = ?, decided_at = ? WHERE id = ?", o.id, now().toISOString(), id);
        return o;
      });
    },

    // reason: sent to the customer, if they gave an email address.
    async rejectRequest(id, input) {
      const reason = text(input.reason, 'Reason', { max: 500 });
      return tx(async (q) => {
        await pendingRequest(q, id);
        await q.run("UPDATE form_requests SET status = 'rejected', reason = ?, decided_at = ? WHERE id = ?", reason, now().toISOString(), id);
        return {};
      });
    },

    // Emails still owed to customers: that their request arrived, or what the shop decided. Oldest first.
    requestMail: async (limit = 20) => db.all(
      `SELECT * FROM form_requests WHERE email != '' AND (mailed = '' OR (status != 'pending' AND mailed != 'decided'))
       ORDER BY id LIMIT ?`, limit),

    // Notes the emails that were sent. A decision sent first means the "received" email is no longer needed.
    async requestMailed(sent) {
      for (const { id, kind } of sent) {
        await db.run("UPDATE form_requests SET mailed = ? WHERE id = ? AND (? = 'decided' OR mailed = '')", kind, id, kind);
      }
    },

    async updateOrder(id, input) {
      const { items, fields } = orderFields(input);
      return tx(async (q) => {
        const current = await order(q, id);
        mustBeOpen(current);
        fields.ordered ||= current.ordered;
        await q.run(`UPDATE orders SET ${Object.keys(fields).map((f) => `${f} = ?`).join(', ')} WHERE id = ?`, ...Object.values(fields), id);
        await q.run('DELETE FROM order_items WHERE order_id = ?', id);
        await saveOrderItems(q, id, items, new Set(current.items.map((i) => i.product_id)));
        if (fields.paid !== current.paid) await logEvent(q, id, 'Payment updated');
        if (fields.ordered !== current.ordered) await logEvent(q, id, `Order date changed to ${fields.ordered}`);
        return order(q, id);
      });
    },

    async setOrderStatus(id, input) {
      if (!Object.hasOwn(EVENTS, input.status)) throw new AppError(400, 'Choose a status from the list.');
      return tx(async (q) => {
        const current = await order(q, id);
        if (current.status === 'done') throw new AppError(409, 'This order is completed. Void its sale to reopen it.');
        if (current.status === input.status) return current;
        await q.run('UPDATE orders SET status = ? WHERE id = ?', input.status, id);
        await logEvent(q, id, current.status === 'cancelled' ? 'Reopened' : EVENTS[input.status]);
        return order(q, id);
      });
    },

    // Records the sale at the prices agreed in the order, and takes the items out of stock.
    async completeOrder(id, input) {
      const payment = text(input.payment, 'Payment method', { required: true, max: 60 });
      return tx(async (q) => {
        const current = await order(q, id);
        if (current.status === 'done') return current; // a repeated click
        mustBeOpen(current);
        if (input.expected_total !== undefined && input.expected_total !== current.total) {
          throw new AppError(409, 'This order changed since you opened it. Check the new total and try again.');
        }
        if (current.paid > current.total || (current.psid && current.items.some((i) => i.price === 0))) {
          throw new AppError(409, 'Some items have no price yet. Set the prices first, in Inventory or with Edit.');
        }
        const needed = new Map();
        const lines = [];
        for (const i of current.items) {
          if (!i.product_id) {
            lines.push({ ...i, product_id: await customProductId(q), custom: true });
            continue;
          }
          const p = await q.get('SELECT * FROM products WHERE id = ?', i.product_id);
          if (i.from_stock) {
            needed.set(p.id, (needed.get(p.id) ?? 0) + i.qty);
            if (needed.get(p.id) > p.stock) {
              throw new AppError(409, `Only ${p.stock} ${p.unit} of ${p.name} in stock. Add stock first, or edit the order and choose "Print to order".`);
            }
          }
          lines.push({ ...i, cost: p.cost, printed: !i.from_stock });
        }
        const saleId = await recordSale(q, {
          ref: null, customer: current.customer, payment, note: `Order #${String(id).padStart(4, '0')}`, discount: current.discount, lines,
        });
        await q.run("UPDATE orders SET status = 'done', sale_id = ? WHERE id = ?", saleId, id);
        await logEvent(q, id, 'Completed');
        return order(q, id);
      });
    },

    async sales({ from, to, q: searchText } = {}) {
      const where = ['1 = 1'];
      const args = [];
      if (day(from, 'From date')) { where.push('s.day >= ?'); args.push(from); }
      if (day(to, 'To date')) { where.push('s.day <= ?'); args.push(to); }
      const search = text(searchText, 'Search');
      if (search) {
        where.push(`(instr(lower(s.customer), lower(?)) OR s.id = ?
          OR EXISTS (SELECT 1 FROM sale_items x WHERE x.sale_id = s.id AND instr(lower(x.name), lower(?))))`);
        const number = /^#?\d{1,9}$/.test(search) ? Number(search.replace('#', '')) : -1;
        args.push(search, number, search);
      }
      const filter = where.join(' AND ');
      const rows = await db.all(`SELECT s.* FROM sales s WHERE ${filter} ORDER BY s.id DESC`, ...args);
      const items = await db.all(`SELECT i.* FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE ${filter} ORDER BY i.id`, ...args);
      const bySale = Map.groupBy(items, (i) => i.sale_id);
      return rows.map((r) => ({ ...r, items: bySale.get(r.id) ?? [] }));
    },
  };
}

module.exports = { openStore, localDay, localTime };
