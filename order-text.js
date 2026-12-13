'use strict';
// Reads an order typed in a fixed format, such as:
//
//   #order Ana Reyes, 0917 123 4567, pickup, due Dec 20, dp 200
//   2 Articulated Dragon Blue
//   1 Name keychain ANA 80
//
// The first line holds the details, separated by commas. Each other line (or each part after a ";") is an item:
// a quantity, then the item's name and colour as in the inventory. Anything not in the inventory is added to it, at the price
// written at the end, or with its price to set later. A line that starts with "custom" is a one-off item, kept out of the inventory.
// Inventory items with no price written get their price from the inventory, at the bulk price for the pieces ordered.

const { unitPrice, piecesOf } = require('./public/pricing');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DELIVERY = /^(pick\s*-?\s*up|meet\s*-?\s*up|deliver|delivery|ship|shipping|lalamove|grab|j\s*&\s*t|jnt|lbc|ninja\s*van|cod\b|courier)/i;
const PHONE = /^\+?[\d\s()-]{7,20}$/;
const PAID = /^(paid|deposit|down\s*payment|dp)\s*:?\s*(?:₱|php|p)?\s*([\d,]+(?:\.\d{1,2})?)$/i;
const PRICE = /^(?:₱|php|p)?\s*([\d,]+(?:\.\d{1,2})?)$/i;

// Words for matching: lower case, accents and punctuation removed, simple plurals made singular.
const words = (text) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
  .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

const pad = (n) => String(n).padStart(2, '0');
const isoDay = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const validDay = (y, m, d) => {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

// "Dec 20", "20 December", "12/20", "2026-12-20", "today", "tomorrow", "Friday". today: YYYY-MM-DD.
// past: the date is on or before today (when it was ordered), not on or after (when it is due).
function readDay(text, today, { past = false } = {}) {
  const t = text.trim().toLowerCase().replace(/[,.]/g, ' ').replace(/\s+/g, ' ');
  const [ty, tm, td] = today.split('-').map(Number);
  const base = new Date(Date.UTC(ty, tm - 1, td));
  const plus = (days) => new Date(base.getTime() + days * 864e5).toISOString().slice(0, 10);
  // Without a year, the next time that date comes round, or the last time when past.
  const upcoming = (m, d) => (past ? [ty, ty - 1] : [ty, ty + 1])
    .filter((y) => validDay(y, m, d)).map((y) => isoDay(y, m, d))
    .find((day) => (past ? day <= today : day >= today)) ?? null;
  if (t === 'today' || t === 'ngayon') return today;
  if (!past && (t === 'tomorrow' || t === 'bukas')) return plus(1);
  if (past && (t === 'yesterday' || t === 'kahapon')) return plus(-1);
  const weekday = WEEKDAYS.findIndex((w) => t.startsWith(w));
  if (weekday >= 0 && /^[a-z]+$/.test(t)) {
    return past ? plus(-((base.getUTCDay() - weekday + 7) % 7)) : plus(((weekday - base.getUTCDay() + 7) % 7) || 7);
  }
  let m;
  if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return validDay(+m[1], +m[2], +m[3]) ? isoDay(+m[1], +m[2], +m[3]) : null;
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) {
    const year = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null;
    if (year) return validDay(year, +m[1], +m[2]) ? isoDay(year, +m[1], +m[2]) : null;
    return upcoming(+m[1], +m[2]);
  }
  const month = (name) => MONTHS.indexOf(name.slice(0, 3)) + 1;
  if ((m = t.match(/^([a-z]+) (\d{1,2})(?: (\d{4}))?$/)) && month(m[1])) {
    return m[3] ? (validDay(+m[3], month(m[1]), +m[2]) ? isoDay(+m[3], month(m[1]), +m[2]) : null) : upcoming(month(m[1]), +m[2]);
  }
  if ((m = t.match(/^(\d{1,2}) ([a-z]+)(?: (\d{4}))?$/)) && month(m[2])) {
    return m[3] ? (validDay(+m[3], month(m[2]), +m[1]) ? isoDay(+m[3], month(m[2]), +m[1]) : null) : upcoming(month(m[2]), +m[1]);
  }
  return null;
}

// The same common colours as the app's colour list, so a new item gets its colour and shade.
const COLORS = {
  White: '#f7f6f2', Black: '#1f1f1f', Gray: '#8c8f93', Silver: '#c3c6ca', Red: '#d22f2f', Orange: '#f27a0c',
  Yellow: '#f9c623', Green: '#2f8f3e', 'Light green': '#8bc34a', Blue: '#1f5fc4', 'Light blue': '#62b3f2',
  Navy: '#1d2f5e', Purple: '#7b3fa0', Pink: '#ec6fa5', Brown: '#7a5140', Beige: '#e6d3ae', Wood: '#b08a5a',
  Gold: '#c9a227', Copper: '#b8703f', Clear: '', 'Glow in the dark': '#d4f5a0', Multicolor: '',
};
const SMALL = new Set(['a', 'an', 'and', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);

// "white samoyed dog" -> { name: 'Samoyed Dog', color: 'White', color_hex: '#f7f6f2' }. Words typed in capitals stay as typed.
function newItem(text) {
  let rest = text;
  let color = '';
  const byLength = Object.keys(COLORS).sort((a, b) => b.length - a.length);
  for (const c of byLength) {
    const at = new RegExp(`(^|\\s)${c.replace(/ /g, '\\s+')}(?=\\s|$)`, 'i');
    if (at.test(rest) && rest.replace(at, ' ').trim()) {
      color = c;
      rest = rest.replace(at, ' ').replace(/\s+/g, ' ').trim();
      break;
    }
  }
  // Capitals for each word, except small words and short ones such as cm, and words already typed with capitals.
  const big = (w, i) => (i === 0 ? /^[a-z]/.test(w) : /^[a-z]{3,}$/.test(w) && !SMALL.has(w));
  const name = rest.split(' ').map((w, i) => (big(w, i) ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
  return { name: name.slice(0, 200), color, color_hex: COLORS[color] ?? '' };
}

const toCents = (text) => Math.round(Number(text.replace(/,/g, '')) * 100);

// The details line: name, phone, pickup or delivery, due date, amount paid. Anything else goes in the note.
function readDetails(line, today, problems) {
  const out = { customer: '', contact: '', delivery: '', due: '', ordered: '', paid: 0, note: [] };
  for (const part of line.split(',').map((p) => p.trim()).filter(Boolean)) {
    let m;
    if ((m = part.match(/^(?:ordered|order date)\s*:?\s+(.+)$/i))) {
      const day = readDay(m[1], today, { past: true });
      if (day && day <= today) out.ordered = day; else problems.push(`"${part}": write the date like Dec 10 or 12/10, today or earlier.`);
    } else if ((m = part.match(/^(?:due|need(?:ed)? by|by)\s*:?\s+(.+)$/i))) {
      const day = readDay(m[1], today);
      if (day) out.due = day; else problems.push(`"${part}": write the date like Dec 20 or 12/20.`);
    } else if ((m = part.match(PAID))) out.paid += toCents(m[2]);
    else if (DELIVERY.test(part)) out.delivery = part;
    else if (PHONE.test(part) && part.replace(/\D/g, '').length >= 7) out.contact = part;
    else if (!out.customer) out.customer = part;
    else out.note.push(part);
  }
  return out;
}

// One item line. Returns { product, qty, price }, { fresh: { name, color, color_hex }, qty, price } for an item to add
// to the inventory, { name, qty, price } for a one-off custom item, or a problem. With no price, price is 0 and unpriced is true.
function readItem(line, products) {
  let text = line.replace(/^[-•*]\s*/, '').trim();
  let qty = 1;
  let first = false; // the quantity was written first, so a number at the end can only be a price
  let m;
  if ((m = text.match(/^(\d{1,4})\s*(?:x|pcs?|pieces?)?\s+(.+)$/i))) [qty, text, first] = [Number(m[1]), m[2], true];
  else if ((m = text.match(/^(.+?)\s+(?:x\s*(\d{1,4})|(\d{1,4})\s*(?:x|pcs?|pieces?))$/i))) [text, qty] = [m[1], Number(m[2] ?? m[3])];
  if (qty < 1) return { problem: `"${line}": the quantity must be at least 1.` };
  // "custom ..." is a one-off, such as a name keychain: it never matches or joins the inventory.
  const oneOff = /^custom\s+\S/i.test(text);
  if (oneOff) text = text.replace(/^custom\s+/i, '');

  // A price at the end: "₱80", "P80", "80", "@ 80".
  let price = null;
  let marked = false;
  const tokens = text.split(/\s+/);
  const last = tokens.at(-1).replace(/^@/, '');
  if (tokens.length > 1 && PRICE.test(last)) {
    marked = /^(₱|php|p)/i.test(last) || /^@/.test(tokens.at(-1));
    price = toCents(last.match(PRICE)[1]);
    tokens.pop();
    if (tokens.at(-1) === '@') tokens.pop();
    text = tokens.join(' ');
  }

  const have = new Set(words(text));
  const named = oneOff ? [] : products.filter((p) => words(p.name).every((w) => have.has(w)));
  const longest = Math.max(0, ...named.map((p) => words(p.name).length));
  const candidates = named.filter((p) => words(p.name).length === longest);
  const colored = candidates.filter((p) => p.color && words(p.color).every((w) => have.has(w)));
  let product = null;
  if (colored.length) {
    const most = Math.max(...colored.map((p) => words(p.color).length));
    const best = colored.filter((p) => words(p.color).length === most);
    if (best.length > 1) return { problem: `"${line}": more than one item matches. Write it as in the inventory.` };
    [product] = best;
  } else if (candidates.length === 1) [product] = candidates;
  else if (candidates.length > 1) {
    const choices = candidates.map((p) => p.color || p.name);
    return { problem: `"${line}": which one? ${choices.slice(0, -1).join(', ')} or ${choices.at(-1)}.` };
  }

  if (product) {
    // A bare number after an inventory item is more likely a misplaced quantity than a price.
    if (price !== null && !marked) return { problem: `"${line}": put the quantity first, like: 2 ${text}. For a different price, write it as ₱${price / 100}.` };
    return { product, qty, price: price ?? product.price, listed: price === null };
  }
  if (price !== null && !marked && !first) return { problem: `"${line}": put the quantity first, like: 1 ${text} ${price / 100}. For ${price / 100} pieces, write: ${price / 100} ${text}.` };
  if (!text) return { problem: `"${line}": the item has no name.` };
  const priced = price === null ? { price: 0, unpriced: true } : { price };
  return oneOff ? { name: text, qty, ...priced } : { fresh: newItem(text), qty, ...priced };
}

// Reads a whole #order message (without the keyword). Returns { order, unpriced } ready for store.createOrder, or { problems }.
// unpriced: the names of custom items whose price is still to be set in the app.
// Returns { empty: true } when there are no item lines, so the caller can show how to write one.
function readOrder(body, products, { today }) {
  const lines = body.split(/\n|;/).map((l) => l.trim());
  const details = lines.shift() ?? '';
  const itemLines = lines.filter(Boolean);
  if (!itemLines.length) return { empty: true, details };
  if (itemLines.length > 50) return { problems: ['That is too many items for one order.'] };

  const problems = [];
  const info = readDetails(details, today, problems);
  const items = [];
  const unpriced = [];
  const listed = []; // [order item, read item] for the inventory items
  for (const line of itemLines) {
    const item = readItem(line, products);
    if (item.problem) problems.push(item.problem);
    else if (item.product) {
      items.push({ product_id: item.product.id, qty: item.qty, price: item.price, from_stock: item.product.stock >= item.qty });
      listed.push([items.at(-1), item]);
    }
    else {
      const fresh = item.fresh && { ...item.fresh, price: item.price };
      const name = fresh ? (fresh.color ? `${fresh.name} (${fresh.color})` : fresh.name) : item.name.slice(0, 200);
      items.push({ product_id: null, name, qty: item.qty, price: item.price, ...(fresh && { new_product: fresh }) });
      if (item.unpriced) unpriced.push(name);
    }
  }
  // Pieces of one design count together across its lines and colours, for the bulk price.
  const pieces = piecesOf(listed.map(([, read]) => read));
  for (const [i, read] of listed) if (read.listed) i.price = unitPrice(read.product, pieces(read.product));
  const total = items.reduce((sum, i) => sum + i.qty * i.price, 0);
  // Until every price is set, the deposit can be more than the total so far.
  if (!problems.length && !unpriced.length && info.paid > total) problems.push('The amount paid is more than the order total.');
  if (problems.length) return { problems };
  return {
    order: {
      customer: info.customer.slice(0, 120) || 'Messenger customer',
      contact: info.contact.slice(0, 120) || 'Messenger',
      delivery: info.delivery.slice(0, 200),
      due: info.due,
      ordered: info.ordered,
      paid: info.paid,
      note: info.note.join(', ').slice(0, 1000),
      items,
    },
    unpriced,
  };
}

const EXAMPLE = '#order Ana Reyes, 0917 123 4567, pickup, due Dec 20, dp 200\n2 Articulated Dragon Blue\n1 custom Name keychain ANA 80';

module.exports = { readOrder, readDay, readItem, newItem, words, EXAMPLE };
