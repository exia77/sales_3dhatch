'use strict';
// All reads and writes to the SQLite file live here.
// Money is stored as whole centavos/cents so totals never pick up rounding errors.
const { DatabaseSync } = require('node:sqlite');
const { createAuth } = require('./auth');
const { AppError } = require('./errors');

const DEFAULT_SETTINGS = {
  shopName: '3DHatch',
  currency: 'PHP',
  paymentMethods: 'Cash, GCash, Bank transfer, Card',
  receiptNote: 'Thank you for your order!',
};
const CURRENCIES = ['PHP', 'USD', 'EUR', 'GBP', 'AUD', 'CAD', 'SGD'];
const MAX_INT = 1_000_000_000;

function localDay(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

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

function openStore(file, { now = () => new Date() } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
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
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      if (/UNIQUE constraint failed.*(sku|products_sku)/.test(err.message)) {
        throw new AppError(409, 'Another item already uses that SKU.');
      }
      throw err;
    }
  }

  function product(id) {
    const row = get('SELECT * FROM products WHERE id = ?', id);
    if (!row) throw new AppError(404, 'That item no longer exists.');
    return row;
  }

  function move(productId, change, reason, { note = '', saleId = null } = {}) {
    const balance = product(productId).stock + change;
    run('UPDATE products SET stock = ? WHERE id = ?', balance, productId);
    run(
      `INSERT INTO movements (product_id, created_at, change, balance, reason, note, sale_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      productId, now().toISOString(), change, balance, reason, note, saleId,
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
    ];
  }

  function settings() {
    const saved = Object.fromEntries(all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));
    return { ...DEFAULT_SETTINGS, ...saved };
  }

  function sale(id) {
    const row = get('SELECT * FROM sales WHERE id = ?', id);
    if (!row) throw new AppError(404, 'That sale does not exist.');
    return { ...row, items: all('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id', id) };
  }

  return {
    close: () => db.close(),
    auth: createAuth(db, { now }),
    backupTo(path) {
      run('VACUUM INTO ?', path);
      // Restoring a backup should not bring old sign-ins back.
      const copy = new DatabaseSync(path);
      copy.exec('DELETE FROM sessions; VACUUM');
      copy.close();
    },
    settings,
    sale,

    saveSettings(input) {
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
      tx(() => {
        for (const [key, value] of Object.entries(next)) {
          run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
        }
      });
      return settings();
    },

    products: () => all('SELECT * FROM products ORDER BY name COLLATE NOCASE'),

    createProduct(input) {
      const fields = productFields(input);
      const opening = int(input.stock ?? 0, 'Opening stock');
      return tx(() => {
        const { lastInsertRowid } = run(
          `INSERT INTO products (name, sku, category, unit, for_sale, cost, price, low_stock, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...fields, now().toISOString(),
        );
        const id = Number(lastInsertRowid);
        if (opening) move(id, opening, 'Opening stock');
        return product(id);
      });
    },

    updateProduct(id, input) {
      const fields = productFields(input);
      return tx(() => {
        product(id);
        run(
          `UPDATE products SET name = ?, sku = ?, category = ?, unit = ?, for_sale = ?, cost = ?, price = ?, low_stock = ?
           WHERE id = ?`,
          ...fields, id,
        );
        return product(id);
      });
    },

    setArchived(id, archived) {
      return tx(() => {
        product(id);
        run('UPDATE products SET archived = ? WHERE id = ?', archived ? 1 : 0, id);
        return product(id);
      });
    },

    changeStock(id, input) {
      const note = text(input.note, 'Note');
      return tx(() => {
        const current = product(id);
        if (input.mode === 'add') {
          move(id, int(input.qty, 'Quantity', { min: 1 }), 'Restock', { note });
        } else if (input.mode === 'remove') {
          const qty = int(input.qty, 'Quantity', { min: 1 });
          if (qty > current.stock) throw new AppError(409, `Only ${current.stock} ${current.unit} in stock.`);
          move(id, -qty, 'Used or damaged', { note });
        } else if (input.mode === 'count') {
          const counted = int(input.qty, 'Counted stock');
          if (counted !== current.stock) move(id, counted - current.stock, 'Stock count', { note });
        } else {
          throw new AppError(400, 'Choose how to change the stock.');
        }
        return product(id);
      });
    },

    movements(id) {
      product(id);
      return all('SELECT * FROM movements WHERE product_id = ? ORDER BY id DESC LIMIT 100', id);
    },

    createSale(input) {
      const ref = text(input.ref, 'Reference', { max: 80 }) || null;
      const customer = text(input.customer, 'Customer', { max: 120 });
      const note = text(input.note, 'Note');
      const payment = text(input.payment, 'Payment method', { required: true, max: 60 });
      const discount = money(input.discount ?? 0, 'Discount');
      if (!Array.isArray(input.items) || !input.items.length) throw new AppError(400, 'Add at least one item to the sale.');

      const wanted = new Map();
      for (const item of input.items) {
        const qty = int(item?.qty, 'Quantity', { min: 1 });
        const productId = int(item.product_id, 'Item', { min: 1 });
        wanted.set(productId, (wanted.get(productId) ?? 0) + qty);
      }

      return tx(() => {
        // A repeated click or retry sends the same ref: return the sale already recorded.
        const existing = ref && get('SELECT id FROM sales WHERE ref = ?', ref);
        if (existing) return sale(existing.id);

        const lines = [...wanted].map(([id, qty]) => {
          const p = product(id);
          if (p.archived || !p.for_sale) throw new AppError(409, `${p.name} is not for sale.`);
          if (p.stock < qty) throw new AppError(409, `Only ${p.stock} ${p.unit} of ${p.name} left in stock.`);
          return { p, qty };
        });
        const subtotal = lines.reduce((sum, { p, qty }) => sum + p.price * qty, 0);
        const cost = lines.reduce((sum, { p, qty }) => sum + p.cost * qty, 0);
        if (discount > subtotal) throw new AppError(400, 'The discount is larger than the sale.');
        const total = subtotal - discount;
        if (input.expected_total !== undefined && input.expected_total !== total) {
          throw new AppError(409, 'A price changed since you started this sale. Check the new total and try again.');
        }

        const at = now();
        const { lastInsertRowid } = run(
          `INSERT INTO sales (ref, created_at, day, customer, payment, note, subtotal, discount, total, cost)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ref, at.toISOString(), localDay(at), customer, payment, note, subtotal, discount, total, cost,
        );
        const saleId = Number(lastInsertRowid);
        for (const { p, qty } of lines) {
          run('INSERT INTO sale_items (sale_id, product_id, name, qty, price, cost) VALUES (?, ?, ?, ?, ?, ?)',
            saleId, p.id, p.name, qty, p.price, p.cost);
          move(p.id, -qty, 'Sale', { saleId });
        }
        return sale(saleId);
      });
    },

    voidSale(id) {
      return tx(() => {
        const current = sale(id);
        if (current.voided_at) throw new AppError(409, 'That sale is already voided.');
        run('UPDATE sales SET voided_at = ? WHERE id = ?', now().toISOString(), id);
        for (const item of current.items) move(item.product_id, item.qty, 'Voided sale', { saleId: id });
        return sale(id);
      });
    },

    sales({ from, to, q } = {}) {
      const where = [];
      const args = [];
      if (day(from, 'From date')) { where.push('s.day >= ?'); args.push(from); }
      if (day(to, 'To date')) { where.push('s.day <= ?'); args.push(to); }
      const search = text(q, 'Search');
      if (search) {
        where.push(`(instr(lower(s.customer), lower(?)) OR s.id = ?
          OR EXISTS (SELECT 1 FROM sale_items i WHERE i.sale_id = s.id AND instr(lower(i.name), lower(?))))`);
        const number = /^#?\d{1,9}$/.test(search) ? Number(search.replace('#', '')) : -1;
        args.push(search, number, search);
      }
      const rows = all(
        `SELECT s.* FROM sales s ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.id DESC`, ...args);
      const itemsFor = db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id');
      return rows.map((r) => ({ ...r, items: itemsFor.all(r.id) }));
    },
  };
}

module.exports = { openStore, localDay };
