'use strict';

/* ---------- Helpers ---------- */

const $ = (sel, root = document) => root.querySelector(sel);
const main = $('#main');
const dialog = $('#dialog');

// Tagged template that escapes every value, unless it is itself html`...`.
class Html { constructor(s) { this.s = s; } toString() { return this.s; } }
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const part = (v) => {
  if (v instanceof Html) return v.s;
  if (Array.isArray(v)) return v.map(part).join('');
  if (v == null || v === false) return '';
  return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
};
const html = (strings, ...values) =>
  new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ''), ''));
const put = (el, content) => { el.innerHTML = part(content); };

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Cannot reach the app. Check that 3DHatch is still running, then try again.');
  }
  const data = await res.json();
  // The session ended. The current sale is kept, so it is still there after signing in again.
  if (res.status === 401) signInPage('Please sign in again to continue.');
  if (!res.ok) throw new Error(data.error);
  return data;
}

const state = { products: [], settings: {}, cart: new Map(), saleRef: null };
const loadProducts = async () => { state.products = await api('GET', '/api/products'); };
const findProduct = (id) => state.products.find((p) => p.id === id);

const cash = (cents) => new Intl.NumberFormat('en-PH', {
  style: 'currency', currency: state.settings.currency, currencyDisplay: 'narrowSymbol',
}).format(cents / 100);
const cashShort = (cents) => new Intl.NumberFormat('en-PH', {
  style: 'currency', currency: state.settings.currency, currencyDisplay: 'narrowSymbol',
  notation: cents >= 1_000_000 ? 'compact' : 'standard', maximumFractionDigits: cents >= 1_000_000 ? 1 : cents % 100 ? 2 : 0,
  minimumFractionDigits: 0,
}).format(cents / 100);
const toCents = (value) => Math.round(Number(value || 0) * 100);
const fromCents = (cents) => (cents / 100).toFixed(2);
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-PH')} ${n === 1 ? one : many}`;
const saleNo = (id) => `#${String(id).padStart(4, '0')}`;
const when = (iso) => new Date(iso).toLocaleString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const dayDate = (key) => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
const dayLabel = (key, opts = { month: 'short', day: 'numeric' }) => dayDate(key).toLocaleDateString('en-PH', opts);
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const isLow = (p) => p.stock <= p.low_stock;
// Bulk prices, from pricing.js: "5+ ₱139 · 10+ ₱129".
const bulkList = (p) => Pricing.tiers(p).map((t) => `${t.min}+ ${cash(t.price)}`).join(' · ');
// The next bulk price this many pieces could reach: "2 more for ₱129 each".
function nextBulk(p, pieces) {
  if (!p.price) return null;
  const next = Pricing.tiers(p).find((t) => t.min > pieces);
  return next && `${next.min - pieces} more for ${cash(next.price)} each`;
}
const methods = () => state.settings.paymentMethods.split(',').map((m) => m.trim());

let toastTimer;
function toast(message) {
  const el = $('#toast');
  // Dialogs sit in the browser's top layer, so this is only shown once they close.
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function openDialog(content) {
  put(dialog, content);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
dialog.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) dialog.close(); });

// Runs a save: blocks double clicks and shows any error next to the form.
async function submit(root, button, action) {
  const error = $('[data-error]', root);
  if (error) error.hidden = true;
  button.disabled = true;
  try {
    await action();
  } catch (err) {
    if (error) { error.textContent = err.message; error.hidden = false; error.scrollIntoView({ block: 'nearest' }); } else toast(err.message);
  } finally {
    button.disabled = false;
  }
}
const errorBox = html`<p class="error" data-error role="alert" hidden></p>`;

/* ---------- Dashboard ---------- */

const PERIODS = { 7: 'last 7 days', 14: 'last 14 days', 30: 'last 30 days', month: 'this month' };
const dashboard = { period: '30' };

// The chosen period and the one before it, as lists of day keys and dates.
function dashboardDates() {
  const now = new Date();
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const monthly = dashboard.period === 'month';
  const length = monthly ? d : Number(dashboard.period);
  const days = Array.from({ length }, (_, i) => dayKey(new Date(y, m, d - length + 1 + i)));
  return {
    days,
    prevFrom: dayKey(monthly ? new Date(y, m - 1, 1) : new Date(y, m, d - length * 2 + 1)),
    // For a month, compare with the same days of last month (or its last day, if it was shorter).
    prevTo: dayKey(monthly ? new Date(y, m - 1, Math.min(d, new Date(y, m, 0).getDate())) : new Date(y, m, d - length)),
    prevName: monthly ? 'the same days last month' : `the previous ${length} days`,
  };
}

const sumOf = (rows, value) => rows.reduce((sum, row) => sum + value(row), 0);

function niceMax(value) {
  // Axis top in whole currency units, split into 4 even steps.
  const step = value / 100 / 4;
  const mag = 10 ** Math.floor(Math.log10(step));
  const nice = [1, 2, 2.5, 5, 10].find((n) => n * mag >= step) * mag;
  return nice * 4 * 100;
}

function chart(days) {
  const peak = Math.max(...days.map((d) => d.total));
  const steps = [0, 1, 2, 3, 4];
  const gridlines = steps.map((n) => html`<div class="grid" style="bottom:${n * 25}%"></div>`);
  if (!peak) return html`<div class="plot">${gridlines}<p class="no-data">No sales in this period yet. Each day's total will show here.</p></div>`;

  const top = niceMax(peak);
  const every = days.length > 14 ? 5 : 1;
  let month = '';
  const labels = days.map((d, i) => {
    if (i % every) return '';
    const isNew = d.day.slice(0, 7) !== month;
    month = d.day.slice(0, 7);
    return isNew ? dayLabel(d.day) : dayDate(d.day).getDate();
  });
  const edge = (i) => (i < days.length * 0.2 ? 'tip-left' : i >= days.length * 0.8 ? 'tip-right' : '');
  return html`
    <div class="chart">
      <div class="yaxis" aria-hidden="true">${steps.map((n) => html`<span style="bottom:${n * 25}%">${cashShort((top / 4) * n)}</span>`)}</div>
      <div class="plot" role="group" aria-label="Sales per day">
        ${gridlines}
        ${days.map((d, i) => html`
          <div class="slot ${edge(i)}" tabindex="0" role="img" aria-label="${dayLabel(d.day)}: ${cash(d.total)}, ${count(d.orders, 'sale')}">
            ${d.total > 0 && html`<i style="height:${(d.total / top) * 100}%"></i>`}
            <span class="tip"><b>${cash(d.total)}</b>${dayLabel(d.day, { weekday: 'short', month: 'short', day: 'numeric' })} · ${count(d.orders, 'sale')}</span>
          </div>`)}
      </div>
      <div class="xaxis" aria-hidden="true">${labels.map((l) => html`<span>${l}</span>`)}</div>
    </div>
    <details><summary>View as table</summary>
      <table><thead><tr><th>Day</th><th class="num">Sales</th><th class="num">Total</th></tr></thead>
      <tbody>${days.map((d) => html`<tr><td>${dayLabel(d.day)}</td><td class="num">${d.orders}</td><td class="num">${cash(d.total)}</td></tr>`)}</tbody></table>
    </details>`;
}

// Everything the three tabs need, worked out from the sales list and the items.
async function loadAnalytics() {
  const { days, prevFrom, prevTo, prevName } = dashboardDates();
  const [rows, orders] = await Promise.all([api('GET', `/api/sales?from=${prevFrom}`), api('GET', '/api/orders'), loadProducts()]);
  state.sales = rows; // lets the View buttons open a receipt
  const counted = rows.filter((s) => !s.voided_at);
  const sales = counted.filter((s) => s.day >= days[0]);

  const perDay = new Map(days.map((day) => [day, { day, orders: 0, total: 0 }]));
  const items = new Map();
  for (const s of sales) {
    const d = perDay.get(s.day);
    if (d) { d.orders += 1; d.total += s.total; }
    for (const i of s.items) {
      // Share a sale's discount across its items, so item totals add up to the sales total.
      const revenue = s.subtotal ? (i.qty * i.price * s.total) / s.subtotal : 0;
      const row = items.get(i.product_id) ?? { product: findProduct(i.product_id), qty: 0, revenue: 0, profit: 0 };
      row.qty += i.qty;
      row.revenue += revenue;
      row.profit += revenue - i.qty * i.cost;
      items.set(i.product_id, row);
    }
  }
  return {
    days, prevName, sales, items, orders,
    perDay: [...perDay.values()],
    before: counted.filter((s) => s.day <= prevTo),
    today: counted.filter((s) => s.day === dayKey(new Date())),
    active: state.products.filter((p) => !p.archived),
    period: PERIODS[dashboard.period],
  };
}

const measures = (sales) => {
  const total = sumOf(sales, (s) => s.total);
  return {
    total,
    profit: sumOf(sales, (s) => s.total - s.cost),
    average: sales.length ? total / sales.length : 0,
    units: sumOf(sales, (s) => sumOf(s.items, (i) => i.qty)),
  };
};
const compared = (now, before, name) => {
  if (!(before > 0)) return '';
  const change = Math.round(((now - before) / before) * 100);
  return change ? `${change > 0 ? 'Up' : 'Down'} ${Math.abs(change)}% on ${name}` : `Same as ${name}`;
};
const groupSum = (rows, key, value) => {
  const groups = new Map();
  for (const row of rows) groups.set(key(row), (groups.get(key(row)) ?? 0) + value(row));
  return [...groups].sort((a, b) => b[1] - a[1]);
};
const tile = (label, value, sub) => html`<div class="card tile"><span class="muted">${label}</span><strong>${value}</strong><span class="muted small">${sub}</span></div>`;
const card = (title, content, note) => html`<section class="card"><h2>${title}</h2>${note && html`<p class="muted small note">${note}</p>`}${content}</section>`;
const hint = (message) => html`<p class="muted">${message}</p>`;

// Labelled amounts with a bar each, for comparing a few groups.
function bars(rows, empty) {
  const peak = Math.max(0, ...rows.map(([, value]) => value));
  if (!peak) return hint(empty);
  return html`<ul class="list">${rows.map(([name, value]) => html`<li class="pay"><span>${name}</span><b class="num">${cash(value)}</b>
    <span class="track" aria-hidden="true">${value > 0 && html`<i style="width:${(value / peak) * 100}%"></i>`}</span></li>`)}</ul>`;
}

function overviewTab({ sales, before, today, items, orders, active, perDay, period, prevName }) {
  const now = measures(sales);
  const low = active.filter(isLow).sort((a, b) => a.stock - b.stock);
  const best = [...items.values()].sort((a, b) => b.qty - a.qty).slice(0, 5);
  const change = compared(now.total, measures(before).total, prevName);
  return html`
    <div class="tiles">
      ${tile('Sales today', cash(measures(today).total), count(today.length, 'sale'))}
      ${tile(`Sales ${period}`, cash(now.total), `${count(sales.length, 'sale')}${change && `. ${change}`}`)}
      ${tile(`Profit ${period}`, cash(now.profit), now.total ? `${Math.round((now.profit / now.total) * 100)}% of sales, after item cost` : 'Sales minus item cost')}
      ${tile('Stock value now', cash(sumOf(active, (p) => p.stock * p.cost)), `${count(active.length, 'item')}, at cost`)}
    </div>
    ${card(`Sales per day, ${period}`, chart(perDay))}
    <div class="cols">
      ${card('Low stock now', low.length ? html`<ul class="list">${low.slice(0, 5).map((p) => html`<li>
          <span>${p.name}<br><span class="tag low">${p.stock ? `${p.stock} ${p.unit} left` : 'Out of stock'}</span></span>
          <button data-act="stock" data-id="${p.id}" aria-label="Restock ${p.name}">Restock</button></li>`)}</ul>
        ${low.length > 5 && html`<p class="muted small">And ${low.length - 5} more in <a href="#inventory">Inventory</a>.</p>`}`
        : hint(active.length ? 'Everything is above its low-stock level.' : 'Items that need restocking will show here.'))}
      ${card(`Best sellers, ${period}`, best.length
        ? html`<ul class="list">${best.map((b) => html`<li><span>${b.product.name}</span><span class="num">${b.qty.toLocaleString('en-PH')} sold</span></li>`)}</ul>`
        : hint('Your most sold items will show here.'))}
    </div>
    <div class="cols">${card('Open orders, next due', orders.length ? html`<ul class="list">${orders.slice(0, 5).map((o) => html`<li>
        <span>${o.customer}: ${itemList(o.items)}<br>${dueTag(o)} <span class="muted small">${STATUS[o.status]}</span></span>
        <button data-act="view-order" data-id="${o.id}" aria-label="View order ${saleNo(o.id)}">View</button></li>`)}</ul>
        ${orders.length > 5 && html`<p class="muted small">And ${orders.length - 5} more in <a href="#orders">Orders</a>.</p>`}`
      : hint('Orders you are working on will show here.'))}
    ${card(`Latest sales, ${period}`, sales.length ? html`<ul class="list">${sales.slice(0, 5).map((s) => html`<li>
        <span>${s.items.map((i) => `${i.qty} × ${i.name}`).join(', ')}<br><span class="muted small">${saleNo(s.id)}, ${when(s.created_at)}</span></span>
        <span class="row end"><b class="num">${cash(s.total)}</b><button data-act="view-sale" data-id="${s.id}" aria-label="View sale ${saleNo(s.id)}">View</button></span></li>`)}</ul>`
      : hint('Sales you record will show here.'))}</div>`;
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function salesTab({ sales, before, items, perDay, period, prevName }) {
  const now = measures(sales);
  const prev = measures(before);
  const rows = [...items.values()].sort((a, b) => b.revenue - a.revenue);
  // Averages, because a period can hold more of one weekday than another.
  const weekdays = WEEKDAYS.flatMap((name, i) => {
    const matching = perDay.filter((d) => (dayDate(d.day).getDay() + 6) % 7 === i);
    return matching.length ? [[name, sumOf(matching, (d) => d.total) / matching.length]] : [];
  });
  const customers = groupSum(sales.filter((s) => s.customer), (s) => s.customer, (s) => s.total).slice(0, 5);
  return html`
    <div class="tiles">
      ${tile('Sales', cash(now.total), compared(now.total, prev.total, prevName) || count(sales.length, 'sale'))}
      ${tile('Profit', cash(now.profit), compared(now.profit, prev.profit, prevName) || 'Sales minus item cost')}
      ${tile('Average sale', cash(now.average), compared(now.average, prev.average, prevName) || 'Sales divided by number of sales')}
      ${tile('Items sold', now.units.toLocaleString('en-PH'), compared(now.units, prev.units, prevName) || `In ${count(sales.length, 'sale')}`)}
    </div>
    ${card(`Sales per day, ${period}`, chart(perDay))}
    <div class="below">${card('What earns the most', rows.length ? html`<div class="scroll"><table class="stack labelled">
      <thead><tr><th>Item</th><th class="num">Sold</th><th class="num">Sales</th><th class="num">Share of sales</th><th class="num">Profit</th><th class="num">Margin</th></tr></thead>
      <tbody>${rows.map((r) => html`<tr><td class="name"><b>${r.product.name}</b></td>
        <td class="num" data-label="Sold">${r.qty.toLocaleString('en-PH')}</td>
        <td class="num" data-label="Sales">${cash(r.revenue)}</td>
        <td class="num" data-label="Share of sales">${now.total ? Math.round((r.revenue / now.total) * 100) : 0}%</td>
        <td class="num" data-label="Profit">${cash(r.profit)}</td>
        <td class="num" data-label="Margin">${r.revenue ? `${Math.round((r.profit / r.revenue) * 100)}%` : 'None'}</td></tr>`)}</tbody></table></div>`
      : hint('Each item you sell will show here with its sales, profit and margin.'), rows.length > 0 && 'Margin is the part of each sale you keep after the cost to make. Discounts are shared across the items in a sale.')}</div>
    <div class="cols">
      ${card('Sales by category', bars(groupSum(rows, (r) => r.product.category || 'No category', (r) => r.revenue), 'Categories will be compared here.'))}
      ${card('Average sales by weekday', bars(weekdays, 'Your busiest days of the week will show here.'))}
      ${card('Payments received', bars(groupSum(sales, (s) => s.payment, (s) => s.total), 'Totals for cash, GCash and other methods will show here.'))}
      ${card('Top customers', bars(customers, 'Enter a customer name on a sale to see your top customers here.'))}
    </div>`;
}

const MIN_HISTORY = 7; // days of sales needed before estimating how long stock lasts

function inventoryTab({ items, active, days, period }) {
  const products = active.filter((p) => p.for_sale);
  const low = active.filter(isLow);
  const out = active.filter((p) => !p.stock);
  const rows = products.map((p) => {
    const sold = items.get(p.id)?.qty ?? 0;
    // An item added partway through the period has only been on sale since then.
    const age = days.filter((d) => d >= dayKey(new Date(p.created_at))).length;
    const perDay = age >= MIN_HISTORY ? sold / age : null;
    const left = !p.stock ? 0 : perDay ? Math.floor(p.stock / perDay) : Infinity;
    return { p, sold, age, perDay, left };
  }).sort((a, b) => a.left - b.left || b.sold - a.sold);
  const idle = rows.filter((r) => r.p.stock && !r.sold && r.age >= MIN_HISTORY).sort((a, b) => b.p.stock * b.p.cost - a.p.stock * a.p.cost);

  const lasts = ({ p, left, perDay }) => {
    if (!p.stock) return html`<span class="tag low">Out of stock</span>`;
    if (perDay === null) return html`<span class="muted">Too early to tell</span>`;
    if (!perDay) return html`<span class="tag">No sales</span>`;
    const text = left < 1 ? 'Less than a day' : left > 365 ? 'Over a year' : `About ${count(left, 'day')}`;
    return left <= 14 ? html`<span class="tag low">${text}</span>` : text;
  };
  return html`
    <div class="tiles">
      ${tile('Stock value', cash(sumOf(active, (p) => p.stock * p.cost)), 'What your stock cost you')}
      ${tile('Worth if all sold', cash(sumOf(products, (p) => p.stock * p.price)), 'Products at full price')}
      ${tile('Need restocking', low.length.toLocaleString('en-PH'), `${out.length.toLocaleString('en-PH')} out of stock`)}
      ${tile('Not selling', idle.length.toLocaleString('en-PH'), `${cash(sumOf(idle, (r) => r.p.stock * r.p.cost))} of stock, at cost`)}
    </div>
    ${card('How long stock will last', rows.length ? html`<div class="scroll"><table class="stack labelled">
      <thead><tr><th>Item</th><th class="num">In stock</th><th class="num">Sold</th><th class="num">Sold per week</th><th class="num">Will last</th><th><span hidden>Actions</span></th></tr></thead>
      <tbody>${rows.map((r) => html`<tr><td class="name"><b>${r.p.name}</b></td>
        <td class="num" data-label="In stock">${r.p.stock.toLocaleString('en-PH')} ${r.p.unit}</td>
        <td class="num" data-label="Sold">${r.sold.toLocaleString('en-PH')}</td>
        <td class="num" data-label="Sold per week">${r.perDay === null ? html`<span class="muted">Not yet</span>` : (r.perDay * 7).toLocaleString('en-PH', { maximumFractionDigits: 1 })}</td>
        <td class="num" data-label="Will last">${lasts(r)}</td>
        <td class="actions"><button data-act="stock" data-id="${r.p.id}" aria-label="Restock ${r.p.name}">Restock</button></td></tr>`)}</tbody></table></div>`
      : hint('Each product will show here with an estimate of when it will run out.'), rows.length > 0 && `Estimated from your average sales (${period}). It needs at least ${MIN_HISTORY} days of sales, and red means 14 days or less. Supplies are not included.`)}
    <div class="cols">
      ${card('Stock value by category', bars(groupSum(active, (p) => p.category || 'No category', (p) => p.stock * p.cost), 'See where your money is tied up once items have a cost and stock.'))}
      ${card(`Not selling, ${period}`, idle.length ? html`<ul class="list">${idle.slice(0, 8).map(({ p }) => html`<li>
          <span>${p.name}<br><span class="muted small">${p.stock.toLocaleString('en-PH')} ${p.unit} in stock</span></span><span class="num">${cash(p.stock * p.cost)}</span></li>`)}</ul>
          ${idle.length > 8 && html`<p class="muted small">And ${idle.length - 8} more.</p>`}`
        : hint('Products in stock with no sales in this period will show here.'))}
    </div>`;
}

const TABS = { overview: ['Overview', overviewTab], sales: ['Sales', salesTab], inventory: ['Inventory', inventoryTab] };

async function dashboardView(tabName) {
  const data = await loadAnalytics();
  const current = Object.hasOwn(TABS, tabName ?? '') ? tabName : 'overview';
  return {
    content: html`
      <div class="head"><h1>Dashboard</h1><div class="row">
        <select id="period" aria-label="Period" class="auto">${['7', '14', '30', 'month'].map((v) => html`<option value="${v}" ${dashboard.period === v && html`selected`}>${PERIODS[v][0].toUpperCase() + PERIODS[v].slice(1)}</option>`)}</select></div></div>
      <nav class="tabs" aria-label="Dashboard">${Object.entries(TABS).map(([key, [label]]) => html`<a href="#dashboard/${key}" ${key === current && html`aria-current="page"`}>${label}</a>`)}</nav>
      ${!data.active.length && html`<div class="card start"><img src="/mark.png" alt=""><div><h2>Start with your first item</h2>
        <p>Add what you sell, plus supplies like filament. This page fills in as you record sales.</p></div>
        <button class="primary" data-act="new-product">Add item</button></div>`}
      ${TABS[current][1](data)}`,
    mount() {
      $('#period').addEventListener('change', async (e) => {
        dashboard.period = e.target.value;
        await render();
        $('#period')?.focus();
      });
    },
  };
}

/* ---------- New sale ---------- */

async function sellView() {
  await loadProducts();
  const sellable = state.products.filter((p) => !p.archived && p.for_sale);
  if (!sellable.length) {
    return {
      content: html`<div class="head"><h1>New sale</h1><a class="btn" href="#orders">Back to orders</a></div>
        <div class="card empty"><img src="/mark.png" alt=""><h2>Nothing to sell yet</h2><p>Add an item with a price first.</p>
        <button class="primary" data-act="new-product">Add item</button></div>`,
    };
  }
  for (const id of state.cart.keys()) if (!sellable.some((p) => p.id === id)) state.cart.delete(id);

  return {
    content: html`
      <div class="head"><h1>New sale</h1><a class="btn" href="#orders">Back to orders</a></div>
      <div class="sell">
        <section aria-label="Items">
          <div class="filters"><label class="grow">Find an item<input type="search" id="find" placeholder="Name, color, SKU or category" autocomplete="off"></label></div>
          <div class="products" id="products"></div>
        </section>
        <form class="card cart" id="cart">
          <h2>Current sale</h2>
          <div id="lines"></div>
          <div class="two">
            <label>Payment<select name="payment">${methods().map((m) => html`<option>${m}</option>`)}</select></label>
            <label>Discount<input name="discount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00"></label>
          </div>
          <label><span>Customer <span class="muted">(optional)</span></span><input name="customer" maxlength="120" autocomplete="off"></label>
          <label><span>Note <span class="muted">(optional)</span></span><input name="note" maxlength="200" autocomplete="off"></label>
          <div class="sum" id="sum"></div>
          ${errorBox}
          <button class="primary big" id="complete">Complete sale</button>
        </form>
      </div>`,
    mount() {
      const form = $('#cart');
      const discount = () => toCents(form.elements.discount.value);
      // Pieces of one design in the cart, all colours together, decide its bulk price.
      const pieces = () => Pricing.piecesOf([...state.cart].map(([id, qty]) => ({ product: findProduct(id), qty })));
      const priceOf = (p, count = pieces()) => Pricing.unitPrice(p, count(p));
      const subtotal = () => { const count = pieces(); return [...state.cart].reduce((sum, [id, qty]) => sum + priceOf(findProduct(id), count) * qty, 0); };

      function drawProducts() {
        const q = $('#find').value.trim().toLowerCase();
        const shown = sellable.filter((p) => `${p.name} ${p.color} ${p.sku} ${p.category}`.toLowerCase().includes(q));
        put($('#products'), shown.length ? shown.map((p) => {
          const left = p.stock - (state.cart.get(p.id) ?? 0);
          return html`<button type="button" class="product" data-add="${p.id}" ${left <= 0 && html`disabled`}>
            <b>${p.name}</b>${colorLabel(p)}<span class="small muted">${p.stock ? `${left} ${p.unit} left` : 'Out of stock'}</span>
            ${Pricing.tiers(p).length > 0 && html`<span class="small muted">Bulk from ${Pricing.tiers(p)[0].min} ${p.unit}</span>`}
            <span class="price">${cash(p.price)}</span></button>`;
        }) : html`<p class="muted">No items match your search.</p>`);
      }
      function drawTotals() {
        const sub = subtotal();
        const off = discount();
        put($('#sum'), html`
          ${off > 0 && html`<div><span>Subtotal</span><span class="num">${cash(sub)}</span></div><div><span>Discount</span><span class="num">−${cash(off)}</span></div>`}
          <div class="total"><span>Total</span><span class="num">${cash(Math.max(0, sub - off))}</span></div>`);
        $('#complete').disabled = !state.cart.size;
      }
      function drawLines() {
        const count = pieces();
        put($('#lines'), state.cart.size ? [...state.cart].map(([id, qty]) => {
          const p = findProduct(id);
          const price = priceOf(p, count);
          const next = nextBulk(p, count(p));
          return html`<div class="line"><b>${p.name}${p.color && html` <span class="muted">(${p.color})</span>`}</b><span class="num">${cash(price * qty)}</span>
            ${(price < p.price || next) && html`<span class="small muted full">${price < p.price && `Bulk price, ${cash(price)} each.`} ${next && `Add ${next}.`}</span>`}
            <span class="qty"><button type="button" data-step="-1" data-id="${id}" aria-label="One less ${p.name}">−</button>
            <input type="number" min="1" max="${p.stock}" step="1" value="${qty}" data-qty="${id}" aria-label="Quantity of ${p.name}">
            <button type="button" data-step="1" data-id="${id}" aria-label="One more ${p.name}" ${qty >= p.stock && html`disabled`}>+</button></span>
            <button type="button" class="link" data-drop="${id}" aria-label="Remove ${p.name}">Remove</button></div>`;
        }) : html`<p class="muted">Choose items to add them here.</p>`);
      }
      const draw = () => { drawProducts(); drawLines(); drawTotals(); };
      function setQty(id, qty) {
        const max = findProduct(id).stock;
        if (qty > max) toast(`Only ${max} ${findProduct(id).unit} in stock.`);
        const next = Math.min(Math.floor(qty) || 0, max);
        if (next > 0) state.cart.set(id, next); else state.cart.delete(id);
        state.saleRef = null;
        draw();
      }

      $('#find').addEventListener('input', drawProducts);
      $('#products').addEventListener('click', (e) => {
        const b = e.target.closest('[data-add]');
        if (!b) return;
        const id = Number(b.dataset.add);
        setQty(id, (state.cart.get(id) ?? 0) + 1);
        $(`[data-add="${id}"]`)?.focus();
      });
      form.addEventListener('click', (e) => {
        const step = e.target.closest('[data-step]');
        const drop = e.target.closest('[data-drop]');
        if (step) {
          const id = Number(step.dataset.id);
          setQty(id, (state.cart.get(id) ?? 0) + Number(step.dataset.step));
          $(`[data-step="${step.dataset.step}"][data-id="${id}"]`)?.focus();
        }
        if (drop) setQty(Number(drop.dataset.drop), 0);
      });
      form.addEventListener('change', (e) => {
        if (e.target.dataset.qty) setQty(Number(e.target.dataset.qty), Number(e.target.value));
      });
      form.elements.discount.addEventListener('input', () => { state.saleRef = null; drawTotals(); });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!state.cart.size) return;
        submit(form, $('#complete'), async () => {
          if (discount() > subtotal()) throw new Error('The discount is larger than the sale.');
          state.saleRef ??= [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
          const f = form.elements;
          let sale;
          try {
            sale = await api('POST', '/api/sales', {
              ref: state.saleRef, payment: f.payment.value, customer: f.customer.value, note: f.note.value,
              discount: discount(), expected_total: subtotal() - discount(),
              items: [...state.cart].map(([product_id, qty]) => ({ product_id, qty })),
            });
          } catch (err) {
            if (!form.isConnected) throw err; // signed out: the sign-in page is showing
            // Stock or prices may have changed in another window: show the current ones.
            await loadProducts().catch(() => {});
            const fresh = state.products.filter((p) => !p.archived && p.for_sale);
            sellable.splice(0, sellable.length, ...fresh);
            for (const id of state.cart.keys()) if (!fresh.some((p) => p.id === id)) state.cart.delete(id);
            draw();
            throw err;
          }
          state.cart.clear();
          state.saleRef = null;
          await render();
          showReceipt(sale, 'Sale complete');
        }).then(() => { if ($('#complete')) $('#complete').disabled = !state.cart.size; });
      });
      draw();
    },
  };
}

function showReceipt(sale, title) {
  openDialog(html`
    <div class="receipt">
      <header><img src="/logo.png" alt="3DHatch">
        ${state.settings.shopName !== '3DHatch' && html`<p><b>${state.settings.shopName}</b></p>`}
        <p class="muted small">Sale ${saleNo(sale.id)} · ${when(sale.created_at)}</p>
        ${sale.voided_at ? html`<span class="tag low">Voided</span>` : title && html`<span class="tag ok foot-tag">${title}</span>`}
      </header>
      <table class="lines"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead>
        <tbody>${sale.items.map((i) => html`<tr><td>${i.name}</td><td class="num">${i.qty}</td><td class="num">${cash(i.price)}</td><td class="num">${cash(i.qty * i.price)}</td></tr>`)}</tbody></table>
      <div class="sum">
        ${sale.discount > 0 && html`<div><span>Subtotal</span><span>${cash(sale.subtotal)}</span></div><div><span>Discount</span><span>−${cash(sale.discount)}</span></div>`}
        <div class="total"><span>Total</span><span>${cash(sale.total)}</span></div>
        <div><span class="muted">Paid by</span><span>${sale.payment}</span></div>
        ${sale.customer && html`<div><span class="muted">Customer</span><span>${sale.customer}</span></div>`}
        ${sale.note && html`<div><span class="muted">Note</span><span>${sale.note}</span></div>`}
      </div>
      ${state.settings.receiptNote && html`<p class="muted" style="text-align:center">${state.settings.receiptNote}</p>`}
      <div class="foot">
        ${!sale.voided_at && html`<button class="danger left" data-act="void" data-id="${sale.id}">Void sale</button>`}
        <button data-act="print">Print</button><button class="primary" data-close autofocus>Done</button>
      </div>
    </div>`);
}

/* ---------- Orders ---------- */

const OPEN = ['new', 'printing', 'ready'];
const STATUS = { new: 'New', printing: 'Printing', ready: 'Ready', done: 'Completed', cancelled: 'Cancelled' };
const NEXT = { new: ['printing', 'Start printing'], printing: ['ready', 'Mark ready'] };
const openFilter = { view: 'open', q: '' };
const closedFilter = { view: 'done', q: '' };

const itemList = (items) => items.map((i) => `${i.qty} × ${i.name}`).join(', ');

function dueTag(order) {
  if (!order.due) return html`<span class="muted small">No due date</span>`;
  const days = Math.round((dayDate(order.due) - dayDate(dayKey(new Date()))) / 864e5);
  const label = dayLabel(order.due);
  if (!OPEN.includes(order.status)) return html`<span class="muted small">Due ${label}</span>`;
  if (days < 0) return html`<span class="tag low">Overdue, ${label}</span>`;
  if (days <= 2) return html`<span class="tag">${['Due today', 'Due tomorrow', `Due ${label}`][days]}</span>`;
  return html`<span class="muted small">Due ${label}</span>`;
}

// Items added from Messenger without a price, still to be priced in Inventory or with Edit.
const unpriced = (order) => (order.items ?? []).some((i) => i.price === 0);

function balanceText(order) {
  const left = order.total - order.paid;
  if (unpriced(order)) return 'Prices to set';
  if (!order.paid) return 'Not paid yet';
  return left > 0 ? `${cash(left)} left to pay` : 'Paid in full';
}

const ORDER_TABS = {
  open: ['Open orders', () => orderList(openFilter)],
  requests: ['Requests', () => requestList()],
  closed: ['Closed orders', () => orderList(closedFilter)],
  sales: ['Sales history', salesHistory],
};

async function ordersView(tabName) {
  [state.requests] = await Promise.all([api('GET', '/api/requests'), loadProducts()]);
  const waiting = state.requests.length;
  // The Requests tab is there once the Google Form is connected, or while requests are waiting.
  const tabs = Object.entries(ORDER_TABS).filter(([key]) => key !== 'requests' || state.settings.formsConnected || waiting);
  const current = tabs.some(([key]) => key === tabName) ? tabName : 'open';
  const tab = ORDER_TABS[current][1]();
  return {
    content: html`
      <div class="head"><h1>Orders</h1>${current === 'sales'
        ? html`<div class="row"><a class="btn" id="export">Export CSV</a><a class="btn primary" href="#sell">New sale</a></div>`
        : html`<div class="row"><a class="btn" href="#sell">New sale</a><button class="primary" data-act="new-order">New order</button></div>`}</div>
      <nav class="tabs" aria-label="Orders">${tabs.map(([key, [label]]) => html`<a href="#orders${key === 'open' ? '' : `/${key}`}" ${key === current && html`aria-current="page"`}>${label}${key === 'requests' && waiting > 0 && html` <span class="count">${waiting}</span>`}</a>`)}</nav>
      ${tab.content}`,
    mount: tab.mount,
  };
}

function orderList(filter) {
  return {
    content: html`
      <div class="filters">
        ${filter === closedFilter && html`<label>Show<select id="view">${[['done', 'Completed'], ['cancelled', 'Cancelled']]
          .map(([v, l]) => html`<option value="${v}" ${filter.view === v && html`selected`}>${l}</option>`)}</select></label>`}
        <label class="grow">Search<input type="search" id="q" value="${filter.q}" placeholder="Customer, item, order or tracking number" autocomplete="off"></label>
      </div>
      <div id="orders"></div>`,
    async mount() {
      let request = 0;
      const load = async () => {
        const mine = ++request;
        const rows = await api('GET', `/api/orders?${new URLSearchParams(filter)}`);
        if (mine !== request || !$('#orders')) return; // a newer search has started
        put($('#orders'), filter === openFilter ? board(rows) : closedOrders(rows));
      };
      const reload = () => load().catch((err) => toast(err.message));
      $('#view')?.addEventListener('change', (e) => { filter.view = e.target.value; reload(); });
      let timer;
      $('#q').addEventListener('input', (e) => { filter.q = e.target.value; clearTimeout(timer); timer = setTimeout(reload, 200); });
      await load();
    },
  };
}

// Order requests from the Google Form, waiting to be approved or rejected. Oldest first.
function requestList() {
  const rows = state.requests;
  return {
    content: rows.length ? html`<div class="requests">${rows.map(requestCard)}</div>`
      : html`<div class="card empty"><img src="/mark.png" alt=""><h2>No requests waiting</h2>
        <p>${state.settings.formsConnected ? 'When a customer sends your Google order form, it waits here until you approve or reject it.'
          : 'GOOGLE-FORM.md explains how to connect a Google Form.'}</p></div>`,
  };
}

function requestCard(r) {
  return html`<article class="card order">
    <div class="order-top"><b>${r.customer}</b><span class="muted small">${when(r.submitted_at)}</span></div>
    <p class="order-note"><span class="muted">Asked for:</span>
${r.items}</p>
    ${r.note && html`<p class="order-note"><span class="muted">Note:</span> ${r.note}</p>`}
    ${(r.phone || r.email) && html`<p class="small" style="margin:0;overflow-wrap:anywhere">${[r.phone, r.email].filter(Boolean).join(' · ')}</p>`}
    <div>${r.due ? html`<span class="muted small">Needed by ${dayLabel(r.due, { weekday: 'short', month: 'short', day: 'numeric' })}</span>` : html`<span class="muted small">No date given</span>`}
      ${r.delivery && html`<span class="tag">${r.delivery}</span>`}</div>
    <div class="row"><button data-act="reject-request" data-id="${r.id}" aria-label="Reject the request from ${r.customer}">Reject</button>
      <button class="primary" data-act="approve-request" data-id="${r.id}" aria-label="Review and approve the request from ${r.customer}">Review and approve</button></div>
  </article>`;
}

function rejectDialog(r) {
  openDialog(html`<form class="form" id="reject-form">
    <h2 style="margin:0">Reject the request from ${r.customer}?</h2>
    <p class="order-note"><span class="muted">Asked for:</span>
${r.items}</p>
    <label><span>Reason <span class="muted">(optional${r.email ? ', included in the email' : ''})</span></span>
      <textarea name="reason" maxlength="500" rows="3" placeholder="For example: we are fully booked until January."></textarea></label>
    <p class="muted small">${r.email ? `${r.customer} gets an email that the order cannot be taken.` : 'They gave no email address, so let them know yourself.'} It cannot be undone.</p>
    ${errorBox}
    <div class="foot"><button type="button" data-close>Go back</button><button class="danger" type="submit">Reject request</button></div></form>`);
  const form = $('#reject-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, $('[type=submit]', form), async () => {
      await api('POST', `/api/requests/${r.id}/reject`, { reason: form.elements.reason.value });
      dialog.close();
      await render();
      toast('Request rejected');
    });
  });
}

function board(rows) {
  if (!rows.length && !openFilter.q) {
    return html`<div class="card empty"><img src="/mark.png" alt=""><h2>No open orders</h2>
      <p>Add an order when a customer asks for something, then follow it from printing to pickup.</p></div>`;
  }
  if (!rows.length) return html`<div class="card empty">No open orders match your search.</div>`;
  return html`<div class="board">${['new', 'printing', 'ready'].map((status) => {
    const list = rows.filter((o) => o.status === status);
    return html`<section class="lane"><h2>${STATUS[status]} <span class="muted">${list.length}</span></h2>
      ${list.length ? list.map((o) => orderCard(o, NEXT[status]
        ? html`<button class="primary" data-act="order-status" data-id="${o.id}" data-status="${NEXT[status][0]}" aria-label="${NEXT[status][1]}, order ${saleNo(o.id)}">${NEXT[status][1]}</button>`
        : html`<button class="primary" data-act="complete-order" data-id="${o.id}" aria-label="Complete order ${saleNo(o.id)}">Complete</button>`))
        : html`<p class="muted small lane-empty">Nothing here.</p>`}</section>`;
  })}${owedLane(rows)}</div>`;
}

// Every open order that still has money to collect, soonest due first.
function owedLane(rows) {
  const owed = rows.filter((o) => unpriced(o) || o.total > o.paid)
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.id - b.id);
  const sum = owed.reduce((total, o) => total + Math.max(0, o.total - o.paid), 0);
  return html`<section class="lane"><h2>Left to pay <span class="muted">${owed.length}</span></h2>
    ${owed.length ? html`<div class="card owed">
      ${sum > 0 && html`<p class="owed-sum"><span class="muted">To collect</span> <b class="num">${cash(sum)}</b></p>`}
      <ul class="list">${owed.map((o) => html`<li>
        <span><b>${o.customer}</b><br><span class="muted small">${saleNo(o.id)}, ${STATUS[o.status]}${o.due ? `, due ${dayLabel(o.due)}` : ''}</span></span>
        <span class="owed-amount">${unpriced(o) ? html`<span class="tag low">Prices to set</span>` : html`<b class="num">${cash(o.total - o.paid)}</b>`}
          <button type="button" class="link" data-act="view-order" data-id="${o.id}" aria-label="View order ${saleNo(o.id)}">View</button></span></li>`)}</ul></div>`
      : html`<p class="muted small lane-empty">Nothing left to collect.</p>`}</section>`;
}

const fromMessenger = (o) => (o.psid ? html`<span class="tag">Messenger</span>` : o.ref?.startsWith('form:') && html`<span class="tag">Order form</span>`);
const priceTag = (o) => unpriced(o) && html`<span class="tag low">Price to set</span>`;

function orderCard(o, buttons) {
  return html`<article class="card order">
    <div class="order-top"><b>${o.customer}</b><span class="muted small">${saleNo(o.id)}</span></div>
    <p>${itemList(o.items)}</p>
    ${o.note && html`<p class="order-note"><span class="muted">Note:</span> ${o.note}</p>`}
    <div>${dueTag(o)} ${fromMessenger(o)} ${priceTag(o)}</div>
    <div class="order-top"><b class="num">${cash(o.total)}</b><span class="muted small">${balanceText(o)}</span></div>
    <div class="row"><button data-act="view-order" data-id="${o.id}" aria-label="View order ${saleNo(o.id)}">View</button>${buttons}</div>
  </article>`;
}

function closedOrders(rows) {
  return html`<div class="table">${rows.length ? html`<table class="stack">
    <thead><tr><th>Order</th><th>Ordered</th><th>Items</th><th>Customer</th><th class="num">Total</th><th><span hidden>Actions</span></th></tr></thead>
    <tbody>${rows.map((o) => html`<tr><td class="sale-no">${saleNo(o.id)}</td><td>${dayLabel(o.ordered, { month: 'short', day: 'numeric', year: 'numeric' })}</td><td class="name">${itemList(o.items)}${o.note && html`<br><span class="muted small">Note: ${o.note}</span>`}</td>
      <td>${o.customer}</td><td class="num amount">${cash(o.total)}</td>
      <td class="actions"><button data-act="view-order" data-id="${o.id}" aria-label="View order ${saleNo(o.id)}">View</button></td></tr>`)}</tbody></table>`
    : html`<p class="empty">${closedFilter.q ? 'No orders match your search.' : `No ${STATUS[closedFilter.view].toLowerCase()} orders yet.`}</p>`}</div>`;
}

async function orderDetails(id) {
  const o = await api('GET', `/api/orders/${id}`);
  const open = OPEN.includes(o.status);
  const row = (label, value) => value && html`<div><span class="muted">${label}</span><span>${value}</span></div>`;
  openDialog(html`<div class="form">
    <div><h2 style="margin:0">Order ${saleNo(o.id)}</h2><p class="muted small">Ordered ${dayLabel(o.ordered, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</p></div>
    ${open ? html`<label>Status<select id="order-status">${['new', 'printing', 'ready'].map((s) => html`<option value="${s}" ${s === o.status && html`selected`}>${STATUS[s]}</option>`)}</select></label>`
      : html`<p><span class="tag ${o.status === 'done' ? 'ok' : 'low'}">${STATUS[o.status]}</span></p>`}
    <div class="scroll-x"><table class="lines"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead>
      <tbody>${o.items.map((i) => html`<tr><td>${i.name}<br><span class="muted small">${!i.product_id ? 'Custom item' : i.from_stock ? 'From stock' : 'Print to order'}</span></td>
        <td class="num">${i.qty}</td><td class="num">${cash(i.price)}</td><td class="num">${cash(i.qty * i.price)}</td></tr>`)}</tbody></table></div>
    <div class="sum">
      ${row('Discount', o.discount > 0 && `−${cash(o.discount)}`)}
      <div class="total"><span>Total</span><span>${cash(o.total)}</span></div>
      ${o.status !== 'done' && row('Paid so far', `${cash(o.paid)}${open ? `. ${balanceText(o)}` : ''}`)}
    </div>
    <div class="sum">${row('Customer', o.customer)}${row('Contact', o.contact)}${row('Due', o.due && dayLabel(o.due, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }))}${row('Delivery', o.delivery)}${row('Note', o.note)}</div>
    <details style="margin:0"><summary>History</summary><ul class="list">${o.events.map((e) => html`<li><span>${e.event}</span><span class="muted small">${when(e.created_at)}</span></li>`)}</ul></details>
    ${errorBox}
    <div class="foot">
      ${open && html`<button class="danger left" data-act="cancel-order" data-id="${o.id}">Cancel order</button>`}
      ${o.status === 'cancelled' && html`<button class="left" data-act="order-status" data-id="${o.id}" data-status="new">Reopen</button>`}
      ${o.sale_id && html`<button class="left" data-act="order-receipt" data-id="${o.sale_id}">Receipt</button>`}
      ${open && html`<button data-act="edit-order" data-id="${o.id}">Edit</button><button class="primary" data-act="complete-order" data-id="${o.id}">Complete</button>`}
      <button data-close>Close</button>
    </div></div>`);
  $('#order-status')?.addEventListener('change', async (e) => {
    const select = e.target;
    select.disabled = true;
    try {
      await api('POST', `/api/orders/${o.id}/status`, { status: select.value });
      await render();
      await orderDetails(o.id);
      $('#order-status')?.focus();
    } catch (err) { select.value = o.status; select.disabled = false; toast(err.message); }
  });
}

// request: a request from the Google Form to approve. The order starts from its details, with what the customer
// asked for in the note, and the shop adds the items.
async function orderDialog(id, { request: r = null } = {}) {
  const [o] = await Promise.all([id ? api('GET', `/api/orders/${id}`) : null, loadProducts()]);
  const sellable = state.products.filter((p) => !p.archived && p.for_sale);
  const today = dayKey(new Date());
  const asked = r && [`Asked for:\n${r.items}`, r.note].filter(Boolean).join('\n\n').slice(0, 1000);
  const v = o ?? (r
    ? { customer: r.customer, contact: [r.phone, r.email].filter(Boolean).join(', ').slice(0, 120), due: r.due, delivery: r.delivery, note: asked, discount: 0, paid: 0, items: [], ordered: r.day }
    : { customer: '', contact: '', due: '', delivery: '', note: '', discount: 0, paid: 0, items: [], ordered: today });
  const ref = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const lines = v.items.map((i) => ({ ...i, price: fromCents(i.price), cost: fromCents(i.cost) }));
  // A product's price follows the price list, at the bulk price for the pieces of its design in the order,
  // until a different price is typed. A saved line follows it if it was saved at the list price or at the
  // regular price, so an order saved before its item had bulk prices gets them when edited.
  const productOf = (l) => l.product_id && findProduct(l.product_id);
  const listPrices = () => {
    const pieces = Pricing.piecesOf(lines.map((l) => ({ product: productOf(l), qty: l.qty })));
    return lines.map((l) => productOf(l) && Pricing.unitPrice(productOf(l), pieces(productOf(l))));
  };
  listPrices().forEach((price, i) => {
    const p = productOf(lines[i]);
    lines[i].auto = Boolean(p) && [price, p.price].includes(toCents(lines[i].price));
    if (lines[i].auto) lines[i].price = fromCents(price);
  });

  openDialog(html`<form class="form" id="order-form" novalidate>
    <h2 style="margin:0">${o ? `Edit order ${saleNo(o.id)}` : r ? `Approve the request from ${r.customer}` : 'New order'}</h2>
    ${r && html`<p class="order-note"><span class="muted">Asked for:</span>\n${r.items}</p>
      <p class="muted small" style="margin:0">Add these items below, set the prices and check the details. This is also kept in the note.${r.email ? ' The customer gets an email with the order once you approve it.' : ''}</p>`}
    <div class="two">
      <label>Customer<input name="customer" value="${v.customer}" required maxlength="120" autocomplete="off" autofocus></label>
      <label><span>Contact <span class="muted">(optional)</span></span><input name="contact" value="${v.contact}" maxlength="120" placeholder="Phone or Facebook" autocomplete="off"></label>
    </div>
    <div id="order-lines" class="order-lines"></div>
    <div class="row">
      <select id="add-item" class="auto" aria-label="Add a product"><option value="">Add a product…</option>${sellable.map((p) => html`<option value="${p.id}">${p.name}${p.color && `, ${p.color}`} (${cash(p.price)}, ${p.stock} in stock)</option>`)}</select>
      <button type="button" id="add-custom">Add custom item</button>
    </div>
    <div class="two">
      <label>Order date<input name="ordered" type="date" value="${v.ordered}" max="${today}" required></label>
      <label><span>Due date <span class="muted">(optional)</span></span><input name="due" type="date" value="${v.due}"></label>
    </div>
    <label><span>Delivery <span class="muted">(optional)</span></span><input name="delivery" value="${v.delivery}" maxlength="200" placeholder="Pickup, or courier and tracking no." autocomplete="off"></label>
    <div class="two">
      <label>Discount<input name="discount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${v.discount ? fromCents(v.discount) : ''}"></label>
      <label>Paid so far<input name="paid" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" value="${v.paid ? fromCents(v.paid) : ''}"></label>
    </div>
    <label><span>Note <span class="muted">(optional)</span></span><textarea name="note" maxlength="1000" rows="2" placeholder="Colour, size or other requests">${v.note}</textarea></label>
    <div class="sum" id="order-sum"></div>
    ${errorBox}
    <div class="foot"><button type="button" data-close>Cancel</button><button class="primary" type="submit">${o ? 'Save changes' : r ? 'Approve and add order' : 'Add order'}</button></div>
  </form>`);
  const form = $('#order-form');
  const f = form.elements;
  const box = $('#order-lines');

  const drawSum = () => {
    const total = lines.reduce((sum, l) => sum + toCents(l.price) * (Number(l.qty) || 0), 0) - toCents(f.discount.value);
    const left = total - toCents(f.paid.value);
    put($('#order-sum'), html`<div class="total"><span>Total</span><span>${cash(Math.max(0, total))}</span></div>
      <div><span class="muted">Left to pay</span><span>${cash(Math.max(0, left))}</span></div>`);
  };
  const drawLines = () => {
    put(box, lines.length ? lines.map((l, i) => html`<div class="order-line">
      ${l.product_id ? html`<b class="wide">${l.name}</b>` : html`<label class="wide">Custom item<input data-line="${i}" data-field="name" value="${l.name}" maxlength="200" autocomplete="off"></label>`}
      <label>Qty<input type="number" min="1" step="1" inputmode="numeric" data-line="${i}" data-field="qty" value="${l.qty}"></label>
      <label>Price each<input type="number" min="0" step="0.01" inputmode="decimal" data-line="${i}" data-field="price" value="${l.price}"></label>
      ${productOf(l) && Pricing.tiers(productOf(l)).length > 0 && html`<span class="small muted wide">Bulk prices: ${bulkList(productOf(l))}</span>`}
      ${l.product_id
        ? html`<label>Source<select data-line="${i}" data-field="from_stock"><option value="1" ${l.from_stock ? html`selected` : ''}>From stock</option><option value="" ${l.from_stock ? '' : html`selected`}>Print to order</option></select></label>`
        : html`<label>Cost to make<input type="number" min="0" step="0.01" inputmode="decimal" data-line="${i}" data-field="cost" value="${l.cost}"></label>`}
      <button type="button" class="link" data-remove="${i}" aria-label="Remove ${l.name || 'custom item'}">Remove</button></div>`)
      : html`<p class="muted">Add what the customer wants.</p>`);
    drawSum();
  };
  // Updates the prices that follow the price list, after a quantity changes or a line is added or removed.
  const reprice = () => {
    listPrices().forEach((price, i) => {
      if (!lines[i].auto) return;
      lines[i].price = fromCents(price);
      const input = $(`[data-line="${i}"][data-field=price]`, box);
      if (input) input.value = lines[i].price;
    });
  };
  const update = (e) => {
    const { line: index, field } = e.target.dataset;
    if (index === undefined) return drawSum();
    lines[index][field] = field === 'from_stock' ? Boolean(e.target.value) : e.target.value;
    if (field === 'price') lines[index].auto = false;
    if (field === 'qty') reprice();
    drawSum();
  };
  form.addEventListener('input', update);
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove]');
    if (b) { lines.splice(Number(b.dataset.remove), 1); reprice(); drawLines(); $('#add-item').focus(); }
  });
  $('#add-item').addEventListener('change', (e) => {
    const p = findProduct(Number(e.target.value));
    e.target.value = '';
    if (!p) return;
    lines.push({ product_id: p.id, name: p.name, qty: 1, price: fromCents(p.price), cost: '', from_stock: p.stock > 0, auto: true });
    reprice();
    drawLines();
    $(`[data-line="${lines.length - 1}"][data-field=qty]`).select();
  });
  $('#add-custom').addEventListener('click', () => {
    lines.push({ product_id: null, name: '', qty: 1, price: '', cost: '' });
    drawLines();
    $(`[data-line="${lines.length - 1}"][data-field=name]`).focus();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, $('[type=submit]', form), async () => {
      const body = {
        ref, customer: f.customer.value, contact: f.contact.value, ordered: f.ordered.value, due: f.due.value, delivery: f.delivery.value, note: f.note.value,
        discount: toCents(f.discount.value), paid: toCents(f.paid.value),
        items: lines.map((l) => ({ product_id: l.product_id, name: l.name, qty: Number(l.qty), price: toCents(l.price), cost: toCents(l.cost), from_stock: Boolean(l.from_stock) })),
      };
      if (o) await api('PUT', `/api/orders/${o.id}`, body);
      else if (r) await api('POST', `/api/requests/${r.id}/approve`, body);
      else await api('POST', '/api/orders', body);
      dialog.close();
      if (!o) openFilter.q = '';
      if (!o && ['#orders/closed', '#orders/requests'].includes(location.hash) && !(r && state.requests.length > 1)) location.hash = 'orders'; // show the new order
      else await render();
      toast(o ? 'Changes saved' : r ? `Order added${r.email ? '. The customer will get an email.' : ''}` : 'Order added');
    });
  });
  drawLines();
}

async function completeOrderDialog(id) {
  const o = await api('GET', `/api/orders/${id}`);
  const left = o.total - o.paid;
  openDialog(html`<form class="form" id="complete-form">
    <div><h2 style="margin:0">Complete order ${saleNo(o.id)}?</h2><p class="muted">${o.customer}: ${itemList(o.items)}</p></div>
    <div class="sum">
      <div><span>Order total</span><span>${cash(o.total)}</span></div>
      ${o.paid > 0 && html`<div><span>Already paid</span><span>−${cash(o.paid)}</span></div>`}
      <div class="total"><span>Collect now</span><span>${cash(left)}</span></div>
    </div>
    <label>Payment<select name="payment">${methods().map((m) => html`<option>${m}</option>`)}</select></label>
    <p class="muted small">This records a sale of ${cash(o.total)} today and updates your stock.</p>
    ${errorBox}
    <div class="foot"><button type="button" data-close>Cancel</button><button class="primary" type="submit" autofocus>Complete order</button></div></form>`);
  const form = $('#complete-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, $('[type=submit]', form), async () => {
      const done = await api('POST', `/api/orders/${o.id}/complete`, { payment: form.elements.payment.value, expected_total: o.total });
      const sale = await api('GET', `/api/sales?q=${done.sale_id}`).then((rows) => rows.find((s) => s.id === done.sale_id));
      await render();
      showReceipt(sale, 'Order complete');
    });
  });
}

/* ---------- Inventory ---------- */

// Common filament colours. Picking one fills in its shade; any other name works too.
const COLORS = {
  White: '#f7f6f2', Black: '#1f1f1f', Gray: '#8c8f93', Silver: '#c3c6ca', Red: '#d22f2f', Orange: '#f27a0c',
  Yellow: '#f9c623', Green: '#2f8f3e', 'Light green': '#8bc34a', Blue: '#1f5fc4', 'Light blue': '#62b3f2',
  Navy: '#1d2f5e', Purple: '#7b3fa0', Pink: '#ec6fa5', Brown: '#7a5140', Beige: '#e6d3ae', Wood: '#b08a5a',
  Gold: '#c9a227', Copper: '#b8703f', Clear: '', 'Glow in the dark': '#d4f5a0', Multicolor: '',
};
const knownColor = (name) => Object.keys(COLORS).find((c) => c.toLowerCase() === name.trim().toLowerCase());
function colorDot(p) {
  if (!p.color) return '';
  const kind = /multi|rainbow/i.test(p.color) ? 'multi' : /clear|transparent/i.test(p.color) ? 'clear' : '';
  if (!kind && !p.color_hex) return '';
  return html`<span class="dot ${kind}" style="${kind ? '' : `background:${p.color_hex}`}" aria-hidden="true"></span>`;
}
const colorLabel = (p) => p.color && html`<span class="color">${colorDot(p)}${p.color}</span>`;

const inventoryFilter = { q: '', show: 'all' };

async function inventoryView() {
  await loadProducts();
  const active = state.products.filter((p) => !p.archived);
  const head = html`<div class="head"><h1>Inventory</h1><div class="row">
    ${active.length > 0 && html`<a class="btn" href="/export/inventory.csv">Export CSV</a>`}
    <button class="primary" data-act="new-product">Add item</button></div></div>`;
  if (!state.products.some((p) => !p.custom)) {
    return { content: html`${head}<div class="card empty"><img src="/mark.png" alt=""><h2>No items yet</h2><p>Add the prints you sell, and supplies like filament and packaging.</p></div>` };
  }
  return {
    content: html`${head}
      <div class="filters">
        <label class="grow">Search<input type="search" id="q" value="${inventoryFilter.q}" placeholder="Name, color, SKU or category" autocomplete="off"></label>
        <label>Show<select id="show">${[['all', 'All items'], ['low', 'Low stock'], ['sale', 'Products for sale'], ['supply', 'Supplies'], ['archived', 'Removed items']]
          .map(([v, l]) => html`<option value="${v}" ${inventoryFilter.show === v && html`selected`}>${l}</option>`)}</select></label>
      </div>
      <div class="table" id="items"></div>`,
    mount() {
      const draw = () => {
        const { show } = inventoryFilter;
        const q = inventoryFilter.q.trim().toLowerCase();
        const rows = state.products.filter((p) => !p.custom && (show === 'archived' ? p.archived : !p.archived)
          && (show !== 'low' || isLow(p)) && (show !== 'sale' || p.for_sale) && (show !== 'supply' || !p.for_sale)
          && `${p.name} ${p.color} ${p.sku} ${p.category}`.toLowerCase().includes(q));
        put($('#items'), rows.length ? html`<table class="stack">
          <thead><tr><th>Item</th><th>Category</th><th class="num">Stock</th><th class="num">Cost</th><th class="num">Price</th><th><span hidden>Actions</span></th></tr></thead>
          <tbody>${rows.map((p) => html`<tr>
            <td class="name"><b>${p.name}</b>${(p.color || p.sku) && html`<span class="item-meta">${colorLabel(p)}${p.sku && html`<span class="muted">${p.sku}</span>`}</span>`}</td>
            <td class="wide-only">${p.category || html`<span class="muted">None</span>`}</td>
            <td class="num stock">${!p.archived && isLow(p) && html`<span class="tag low">${p.stock ? 'Low' : 'Out'}</span> `}${p.stock.toLocaleString('en-PH')} ${p.unit}</td>
            <td class="num wide-only">${cash(p.cost)}</td>
            <td class="num">${!p.for_sale ? html`<span class="tag">Supply</span>` : p.price ? cash(p.price) : html`<span class="tag low">Price to set</span>`}
              ${p.for_sale > 0 && p.price > 0 && Pricing.tiers(p).length > 0 && html`<span class="bulk-note">Bulk ${bulkList(p)}</span>`}</td>
            <td class="actions">${p.archived
              ? html`<button data-act="restore" data-id="${p.id}" aria-label="Restore ${p.name}">Restore</button>`
              : html`<button data-act="stock" data-id="${p.id}" aria-label="Change stock of ${p.name}">Stock</button>
                <button data-act="edit-product" data-id="${p.id}" aria-label="Edit ${p.name}">Edit</button>`}</td>
          </tr>`)}</tbody></table>` : html`<p class="empty">No items match.</p>`);
      };
      $('#q').addEventListener('input', (e) => { inventoryFilter.q = e.target.value; draw(); });
      $('#show').addEventListener('change', (e) => { inventoryFilter.show = e.target.value; draw(); });
      draw();
    },
  };
}

function productDialog(p) {
  const categories = [...new Set(state.products.map((x) => x.category).filter(Boolean))].sort();
  const v = p ?? { name: '', sku: '', category: '', unit: 'pcs', for_sale: 1, cost: 0, price: 0, low_stock: 3, color: '', color_hex: '', bulk_prices: [] };
  const usedColors = state.products.filter((x) => x.color && !knownColor(x.color)).map((x) => x.color);
  openDialog(html`
    <form class="form" id="product-form">
      <h2 style="margin:0">${p ? 'Edit item' : 'Add item'}</h2>
      <label>Name<input name="name" value="${v.name}" required maxlength="200" autocomplete="off" autofocus></label>
      <label class="check"><input type="checkbox" name="for_sale" ${v.for_sale ? html`checked` : ''}>
        <span>I sell this item <span class="muted">(untick for supplies like filament)</span></span></label>
      <div class="two">
        <label><span data-cost-label></span><input name="cost" type="number" min="0" max="10000000" step="0.01" inputmode="decimal" value="${p ? fromCents(v.cost) : ''}" placeholder="0.00"></label>
        <label data-price>Selling price<input name="price" type="number" min="0" max="10000000" step="0.01" inputmode="decimal" value="${p && v.for_sale ? fromCents(v.price) : ''}" placeholder="0.00"></label>
      </div>
      <fieldset class="bulk" data-bulk>
        <legend>Bulk prices <span class="muted">(optional)</span></legend>
        <p class="muted small">A lower price each when a customer buys more, like 5 or more for ₱139 each. All colors of an item with the same name count together.</p>
        <div class="bulk-rows" id="bulk-rows"></div>
        <button type="button" id="add-bulk">Add bulk price</button>
      </fieldset>
      <div class="two">
        ${!p && html`<label>Stock on hand<input name="stock" type="number" min="0" step="1" inputmode="numeric" placeholder="0"></label>`}
        <label>Warn me when stock reaches<input name="low_stock" type="number" min="0" step="1" inputmode="numeric" value="${v.low_stock}" required></label>
      </div>
      <div class="two">
        <label>Category<input name="category" value="${v.category}" maxlength="60" list="categories" autocomplete="off"></label>
        <label>Unit<input name="unit" value="${v.unit}" maxlength="20" list="units" autocomplete="off"></label>
      </div>
      <label><span>Color <span class="muted">(optional)</span></span><span class="color-field">
          <input name="color" value="${v.color}" maxlength="40" list="colors" autocomplete="off" placeholder="e.g. Red">
          <input name="color_hex" type="color" value="${v.color_hex || '#cccccc'}" aria-label="Color shade" title="Choose the exact shade"></span></label>
      <label><span>SKU <span class="muted">(optional)</span></span><input name="sku" value="${v.sku}" maxlength="60" autocomplete="off"></label>
      <datalist id="colors">${[...new Set([...Object.keys(COLORS), ...usedColors])].map((c) => html`<option value="${c}">`)}</datalist>
      <datalist id="categories">${categories.map((c) => html`<option value="${c}">`)}</datalist>
      <datalist id="units">${['pcs', 'set', 'pack', 'spool', 'g', 'ml'].map((u) => html`<option value="${u}">`)}</datalist>
      ${errorBox}
      <div class="foot">
        ${p && html`<button type="button" class="danger left" data-act="archive" data-id="${p.id}">Remove</button>`}
        <button type="button" data-close>Cancel</button><button class="primary" type="submit">${p ? 'Save changes' : 'Add item'}</button>
      </div>
    </form>`);
  const form = $('#product-form');
  const f = form.elements;
  const bulkRow = (t = { min: '', price: '' }) => html`<div class="bulk-row">
    <label>Pieces or more<input type="number" min="2" step="1" inputmode="numeric" data-bulk-min value="${t.min}" placeholder="5"></label>
    <label>Price each<input type="number" min="0" step="0.01" inputmode="decimal" data-bulk-price value="${t.price === '' ? '' : fromCents(t.price)}" placeholder="0.00"></label>
    <button type="button" class="link" data-bulk-remove>Remove</button></div>`;
  const bulkBox = $('#bulk-rows', form);
  put(bulkBox, (v.bulk_prices ?? []).map(bulkRow));
  $('#add-bulk', form).addEventListener('click', () => {
    bulkBox.insertAdjacentHTML('beforeend', part(bulkRow()));
    $('.bulk-row:last-child [data-bulk-min]', bulkBox).focus();
  });
  bulkBox.addEventListener('click', (e) => {
    if (e.target.closest('[data-bulk-remove]')) { e.target.closest('.bulk-row').remove(); $('#add-bulk', form).focus(); }
  });
  // Rows left empty are ignored.
  const bulkPrices = () => [...bulkBox.querySelectorAll('.bulk-row')]
    .map((row) => [$('[data-bulk-min]', row).value.trim(), $('[data-bulk-price]', row).value.trim()])
    .filter(([min, price]) => min || price)
    .map(([min, price]) => ({ min: Number(min), price: toCents(price) }));
  const sync = () => {
    $('[data-price]', form).hidden = !f.for_sale.checked;
    $('[data-bulk]', form).hidden = !f.for_sale.checked;
    f.price.required = f.for_sale.checked;
    $('[data-cost-label]', form).textContent = f.for_sale.checked ? 'Cost to make' : 'Cost per unit';
  };
  f.for_sale.addEventListener('change', sync);
  sync();
  // The shade is kept only once the colour has one: picked by hand, a known colour, or saved before.
  let shade = v.color_hex;
  const syncColor = () => {
    const known = knownColor(f.color.value);
    if (known !== undefined) shade = COLORS[known];
    if (!f.color.value.trim()) shade = '';
    if (shade) f.color_hex.value = shade;
    f.color_hex.hidden = !f.color.value.trim() || /multi|rainbow|clear|transparent/i.test(f.color.value);
  };
  f.color.addEventListener('input', syncColor);
  f.color_hex.addEventListener('input', () => { shade = f.color_hex.value; });
  syncColor();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, e.submitter ?? $('[type=submit]', form), async () => {
      const body = {
        name: f.name.value, sku: f.sku.value, color: knownColor(f.color.value) ?? f.color.value, color_hex: f.color_hex.hidden ? '' : shade, category: f.category.value, unit: f.unit.value, for_sale: f.for_sale.checked,
        cost: toCents(f.cost.value), price: f.for_sale.checked ? toCents(f.price.value) : 0, low_stock: Number(f.low_stock.value),
        bulk_prices: f.for_sale.checked ? bulkPrices() : [],
      };
      if (p) await api('PUT', `/api/products/${p.id}`, body);
      else await api('POST', '/api/products', { ...body, stock: Number(f.stock.value) });
      dialog.close();
      await render();
      toast(p ? 'Changes saved' : 'Item added');
    });
  });
}

async function stockDialog(p) {
  const history = await api('GET', `/api/products/${p.id}/movements`);
  openDialog(html`
    <form class="form" id="stock-form">
      <div><h2 style="margin:0">${p.name}</h2><p class="muted">${p.stock.toLocaleString('en-PH')} ${p.unit} in stock</p></div>
      <div class="two">
        <label>What happened<select name="mode"><option value="add">New stock added</option><option value="remove">Used or damaged</option><option value="count">Counted the stock</option></select></label>
        <label><span data-qty-label></span><input name="qty" type="number" step="1" inputmode="numeric" required autofocus></label>
      </div>
      <label><span>Note <span class="muted">(optional)</span></span><input name="note" maxlength="200" autocomplete="off"></label>
      <p>New stock: <b data-result></b></p>
      ${errorBox}
      <div class="foot"><button type="button" data-close>Cancel</button><button class="primary" type="submit">Save stock</button></div>
      <details><summary>Stock history</summary>
        ${history.length ? html`<ul class="list">${history.map((m) => html`<li>
          <span>${m.reason}${m.sale_id && ` ${saleNo(m.sale_id)}`}${m.note && html` <span class="muted">(${m.note})</span>`}<br><span class="muted small">${when(m.created_at)}</span></span>
          <span class="num"><b>${m.change > 0 ? '+' : '−'}${Math.abs(m.change).toLocaleString('en-PH')}</b><br><span class="muted small">${m.balance.toLocaleString('en-PH')} left</span></span></li>`)}</ul>`
          : html`<p class="muted">No changes yet.</p>`}
      </details>
    </form>`);
  const form = $('#stock-form');
  const f = form.elements;
  const sync = () => {
    const counting = f.mode.value === 'count';
    f.qty.min = counting ? 0 : 1;
    if (f.mode.value === 'remove') f.qty.max = p.stock; else f.qty.removeAttribute('max');
    $('[data-qty-label]', form).textContent = counting ? `Counted (${p.unit})` : `Quantity (${p.unit})`;
    const qty = Number(f.qty.value);
    const next = f.qty.value === '' ? p.stock : { add: p.stock + qty, remove: p.stock - qty, count: qty }[f.mode.value];
    $('[data-result]', form).textContent = `${next.toLocaleString('en-PH')} ${p.unit}`;
  };
  form.addEventListener('input', sync);
  sync();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, $('[type=submit]', form), async () => {
      await api('POST', `/api/products/${p.id}/stock`, { mode: f.mode.value, qty: Number(f.qty.value), note: f.note.value });
      dialog.close();
      await render();
      toast('Stock updated');
    });
  });
}

/* ---------- Sales ---------- */

const salesFilter = { range: '30', from: '', to: '', q: '' };

function rangeDates() {
  const now = new Date();
  const back = (n) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
  switch (salesFilter.range) {
    case 'today': return { from: back(0), to: back(0) };
    case '7': return { from: back(6), to: back(0) };
    case '30': return { from: back(29), to: back(0) };
    case 'month': return { from: `${dayKey(now).slice(0, 7)}-01`, to: back(0) };
    case 'custom': return { from: salesFilter.from, to: salesFilter.to };
    default: return { from: '', to: '' };
  }
}

function salesHistory() {
  return {
    content: html`
      <div class="filters">
        <label>Period<select id="range">${[['today', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['month', 'This month'], ['all', 'All time'], ['custom', 'Custom dates']]
          .map(([v, l]) => html`<option value="${v}" ${salesFilter.range === v && html`selected`}>${l}</option>`)}</select></label>
        <label data-custom>From<input type="date" id="from" value="${salesFilter.from}"></label>
        <label data-custom>To<input type="date" id="to" value="${salesFilter.to}"></label>
        <label class="grow">Search<input type="search" id="q" value="${salesFilter.q}" placeholder="Customer, item or sale number" autocomplete="off"></label>
      </div>
      <p id="summary" style="margin-bottom:12px"></p>
      <div class="table" id="sales"></div>`,
    async mount() {
      let request = 0;
      const load = async () => {
        const mine = ++request;
        const query = new URLSearchParams({ ...rangeDates(), q: salesFilter.q });
        for (const el of document.querySelectorAll('[data-custom]')) el.hidden = salesFilter.range !== 'custom';
        $('#export').href = `/export/sales.csv?${query}`;
        const rows = await api('GET', `/api/sales?${query}`);
        if (mine !== request || !$('#sales')) return; // a newer search has started
        const valid = rows.filter((s) => !s.voided_at);
        const total = valid.reduce((sum, s) => sum + s.total, 0);
        const profit = valid.reduce((sum, s) => sum + s.total - s.cost, 0);
        put($('#summary'), html`<b>${cash(total)}</b> from ${count(valid.length, 'sale')}, <b>${cash(profit)}</b> profit`);
        put($('#sales'), rows.length ? html`<table class="stack">
          <thead><tr><th>Sale</th><th>Date</th><th>Items</th><th>Customer</th><th>Payment</th><th class="num">Total</th><th><span hidden>Actions</span></th></tr></thead>
          <tbody>${rows.map((s) => html`<tr class="${s.voided_at ? 'voided' : ''}">
            <td class="sale-no">${saleNo(s.id)}${s.voided_at && html`<br> <span class="tag">Voided</span>`}</td><td>${when(s.created_at)}</td>
            <td class="name">${s.items.map((i) => `${i.qty} × ${i.name}`).join(', ')}</td>
            <td>${s.customer}</td><td>${s.payment}</td><td class="num amount">${cash(s.total)}</td>
            <td class="actions"><button data-act="view-sale" data-id="${s.id}" aria-label="View sale ${saleNo(s.id)}">View</button></td></tr>`)}</tbody></table>`
          : html`<p class="empty">No sales found for this period or search.</p>`);
        state.sales = rows;
      };
      const reload = () => load().catch((err) => toast(err.message));
      $('#range').addEventListener('change', (e) => {
        if (e.target.value === 'custom' && !salesFilter.from) {
          Object.assign(salesFilter, rangeDates());
          $('#from').value = salesFilter.from;
          $('#to').value = salesFilter.to;
        }
        salesFilter.range = e.target.value;
        reload();
      });
      for (const key of ['from', 'to']) $(`#${key}`).addEventListener('change', (e) => { salesFilter[key] = e.target.value; reload(); });
      let timer;
      $('#q').addEventListener('input', (e) => { salesFilter.q = e.target.value; clearTimeout(timer); timer = setTimeout(reload, 200); });
      await load();
    },
  };
}

/* ---------- Settings ---------- */

async function settingsView() {
  const s = state.settings;
  return {
    content: html`
      <div class="head"><h1>Settings</h1></div>
      <div class="cols" style="margin:0;align-items:start">
        <form class="card form" id="settings-form">
          <h2 style="margin:0">Shop</h2>
          <label>Shop name<input name="shopName" value="${s.shopName}" required maxlength="80"></label>
          <label>Currency<select name="currency">${[['PHP', 'Philippine peso (₱)'], ['USD', 'US dollar ($)'], ['EUR', 'Euro (€)'], ['GBP', 'British pound (£)'], ['AUD', 'Australian dollar ($)'], ['CAD', 'Canadian dollar ($)'], ['SGD', 'Singapore dollar ($)']]
            .map(([v, l]) => html`<option value="${v}" ${s.currency === v && html`selected`}>${l}</option>`)}</select>
            <span class="muted">Changes the symbol only. Amounts are not converted.</span></label>
          <label>Payment methods<input name="paymentMethods" value="${s.paymentMethods}" required maxlength="300"><span class="muted">Separate with commas.</span></label>
          <label>Receipt message<input name="receiptNote" value="${s.receiptNote}" maxlength="300"></label>
          ${errorBox}
          <div class="foot"><button class="primary" type="submit">Save settings</button></div>
        </form>
        <div class="form">
        <section class="card form">
          <h2 style="margin:0">Facebook Messenger <span class="tag ${s.messengerConnected ? 'ok' : ''}">${s.messengerConnected ? 'Connected' : 'Not set up'}</span></h2>
          <p>When an order is agreed in a customer's chat on your Facebook Page, type it there like this. It is added here, and the order list is posted in the chat.</p>
          <pre class="example">#order Ana Reyes, 0917 123 4567, pickup, due Dec 20, dp 200
2 Articulated Dragon Blue
1 custom Name keychain ANA 80</pre>
          <p class="muted">First line: name, phone, pickup or delivery, due date, deposit, and "ordered Dec 10" if it was not today, in any order. Then one item per line: the quantity, then the name and colour as in Inventory. Anything else is added to Inventory: put its price at the end, or set it later in Inventory. Start a line with "custom" for a one-off, like a name keychain. The customer sees these messages too.${!s.messengerConnected && ' MESSENGER.md explains how to connect your Page.'}</p>
        </section>
        <section class="card form">
          <h2 style="margin:0">Google order form <span class="tag ${s.formsConnected ? 'ok' : ''}">${s.formsConnected ? 'Connected' : 'Not set up'}</span></h2>
          <p>Customers send their order with a Google Form. Each one waits under <b>Orders > Requests</b> until you approve it, which adds the order, or reject it. Customers who give an email address are emailed both times, from your Gmail.</p>
          ${!s.formsConnected && html`<p class="muted">GOOGLE-FORM.md explains how to set it up.</p>`}
        </section>
        <form class="card form" id="password-form">
          <h2 style="margin:0">Account</h2>
          <p>Signed in as <b>${state.username}</b></p>
          <input type="text" name="username" value="${state.username}" autocomplete="username" hidden>
          ${passwordField('Current password', 'current', 'current-password')}
          ${passwordField('New password', 'password', 'new-password', `${NEW_PASSWORD_NOTE} Other devices will be signed out.`)}
          ${errorBox}
          <div class="foot"><button type="button" class="left" data-act="sign-out">Sign out</button><button class="primary" type="submit">Change password</button></div>
        </form>
        <section class="card form">
          <h2 style="margin:0">Two-step sign-in <span class="tag ${state.twoStep ? 'ok' : ''}">${state.twoStep ? 'On' : 'Off'}</span></h2>
          <p>Signing in also needs a code from your phone, so a stolen password is not enough.</p>
          <div class="row"><button data-act="two-step">${state.twoStep ? 'Set up a new phone' : 'Turn on'}</button>
            ${state.twoStep && !state.twoStepRequired && html`<button class="danger" data-act="two-step-off">Turn off</button>`}</div>
        </section>
        <section class="card form">
          <h2 style="margin:0">Backup</h2>
          <p>Download a backup regularly and keep it somewhere else, such as a USB drive or cloud folder. It holds your items and sales, but not your login.</p>
          <div><a class="btn" href="/export/backup.db">Download backup</a></div>
        </section>
        </div>
      </div>`,
    mount() {
      const form = $('#settings-form');
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        submit(form, $('[type=submit]', form), async () => {
          state.settings = await api('PUT', '/api/settings', Object.fromEntries(new FormData(form)));
          await render();
          toast('Settings saved');
        });
      });
      const account = $('#password-form');
      account.addEventListener('submit', (e) => {
        e.preventDefault();
        submit(account, $('[type=submit]', account), async () => {
          await api('POST', '/api/password', { current: account.elements.current.value, password: account.elements.password.value });
          account.reset();
          toast('Password changed');
        });
      });
    },
  };
}

/* ---------- Sign in ---------- */

const MIN_PASSWORD = 12;
const NEW_PASSWORD_NOTE = `At least ${MIN_PASSWORD} characters. A few unrelated words work well.`;

function passwordField(label, name, autocomplete, note) {
  return html`<div class="form" style="gap:5px"><label for="pw-${name}">${label}</label>
    <div class="password"><input id="pw-${name}" name="${name}" type="password" required maxlength="200" autocomplete="${autocomplete}" ${autocomplete === 'new-password' && html`minlength="${MIN_PASSWORD}"`}>
    <button type="button" data-act="show-password" data-for="pw-${name}" aria-pressed="false" aria-label="Show ${label.toLowerCase()}">Show</button></div>
    ${note && html`<span class="muted small">${note}</span>`}</div>`;
}

// setup: creating the first login. needSetupCode: the app is online, so a stranger must not be able to do that first.
function signInPage(message, { setup = false, needSetupCode = false } = {}) {
  renderId += 1; // stop any page that is still loading from replacing this one
  if (dialog.open) dialog.close();
  if ($('#auth')) return;
  document.body.classList.add('signed-out');
  put(main, html`<form class="card form auth" id="auth">
    <img src="/logo.png" alt="3DHatch">
    <h1>${setup ? 'Create your login' : 'Sign in'}</h1>
    ${(message || setup) && html`<p class="muted intro">${message || 'You will use this to open 3DHatch from now on.'}</p>`}
    ${setup && needSetupCode && html`<label>Setup code<input name="setupCode" required autocomplete="off" autocapitalize="none" spellcheck="false">
      <span class="muted">The SETUP_CODE you chose when you put the app online.</span></label>`}
    <div class="form" data-step="password">
      <label>Username<input name="username" required minlength="${setup ? 3 : 1}" maxlength="40" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
      ${passwordField('Password', 'password', setup ? 'new-password' : 'current-password', setup && NEW_PASSWORD_NOTE)}
      <label class="check"><input type="checkbox" name="remember"><span>Remember me<br><span class="muted">Stay signed in on this device for 30 days. Leave unticked on a shared device.</span></span></label>
    </div>
    <div class="form" data-step="code" hidden>
      <label>Code from your authenticator app<input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="40">
        <span class="muted">Lost your phone? Enter one of your recovery codes instead.</span></label>
    </div>
    ${errorBox}
    <button class="primary big" type="submit">${setup ? 'Create login' : 'Sign in'}</button>
    <button type="button" class="link" data-back hidden>Back</button>
    ${!setup && html`<details><summary>Forgot your password?</summary><p class="small">On your computer, open a terminal in the app's folder and run <b>npm run reset-login</b>, then create a new login. Your items and sales are kept. The steps are in the README, and in DEPLOY.md if the app is online.</p></details>`}
  </form>`);
  const form = $('#auth');
  const f = form.elements;
  const showStep = (name) => {
    for (const el of form.querySelectorAll('[data-step]')) el.hidden = el.dataset.step !== name;
    $('[data-back]', form).hidden = name !== 'code';
    f.code.required = name === 'code';
    f.code.value = '';
    (name === 'code' ? f.code : f.setupCode ?? f.username).focus();
  };
  showStep('password');
  $('[data-back]', form).addEventListener('click', () => { f.password.value = ''; $('[data-error]', form).hidden = true; showStep('password'); });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, $('[type=submit]', form), async () => {
      const result = await api('POST', setup ? '/api/setup' : '/api/login', {
        username: f.username.value, password: f.password.value, remember: f.remember.checked,
        code: setup ? f.setupCode?.value : f.code.value,
      });
      if (result.needCode) return showStep('code');
      await signedIn(result, f.password.value);
    });
  });
}

// Walks through turning on two-step sign-in inside root: password, QR code, then recovery codes.
function twoStepSetup(root, { password = '', intro, onCancel, onDone }) {
  const buttons = (label) => html`<div class="foot">${onCancel && html`<button type="button" data-cancel>Cancel</button>`}<button class="primary" type="submit">${label}</button></div>`;
  const step = (content, action) => {
    put(root, html`<form class="form">${content}</form>`);
    const form = $('form', root);
    $('[data-cancel]', form)?.addEventListener('click', onCancel);
    $('input:not([type=checkbox])', form)?.focus();
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(form, $('[type=submit]', form), () => action(form.elements)); });
  };

  const askPassword = () => step(html`<h2 style="margin:0">Two-step sign-in</h2>${intro && html`<p>${intro}</p>`}
    ${passwordField('Your password', 'confirm', 'current-password')}${errorBox}${buttons('Continue')}`,
  async (f) => { password = f.confirm.value; await showQr(); });

  async function showQr() {
    const { secret, uri, qr } = await api('POST', '/api/two-step/start', { password });
    step(html`<h2 style="margin:0">Set up two-step sign-in</h2>${intro && html`<p>${intro}</p>`}
      <ol class="steps"><li>Install an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 2FAS.</li>
        <li>In that app, add an account and scan this code.</li></ol>
      <svg class="qr" viewBox="-4 -4 ${qr.size + 8} ${qr.size + 8}" role="img" aria-label="QR code for your authenticator app"><rect x="-4" y="-4" width="100%" height="100%" fill="#fff"/><path d="${qr.path}" fill="#000"/></svg>
      <details style="margin:0"><summary>Can't scan it?</summary><p class="small">On this phone, <a href="${uri}">open your authenticator app</a>. Or type this key into it:<br><b class="key">${secret.match(/.{4}/g).join(' ')}</b></p></details>
      <label>Enter the 6-digit code it shows<input name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="10"></label>
      ${errorBox}${buttons('Turn on')}`,
    async (f) => showRecovery((await api('POST', '/api/two-step/confirm', { code: f.code.value })).recoveryCodes));
  }

  function showRecovery(codes) {
    step(html`<h2 style="margin:0">Save your recovery codes</h2>
      <p>If you lose your phone, each of these lets you sign in once. <b>They are only shown now.</b> Print them or write them down, and keep them somewhere safe away from your phone.</p>
      <ul class="codes">${codes.map((c) => html`<li>${c}</li>`)}</ul>
      <div><button type="button" data-copy>Copy codes</button></div>
      <label class="check"><input type="checkbox" required><span>I have saved these codes</span></label>
      ${errorBox}<div class="foot"><button class="primary" type="submit">Done</button></div>`, onDone);
    $('[data-copy]', root).addEventListener('click', async (e) => {
      try { await navigator.clipboard.writeText(codes.join('\n')); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Select and copy them instead'; }
    });
  }

  if (password) {
    showQr().catch((err) => { password = ''; askPassword(); const box = $('[data-error]', root); box.textContent = err.message; box.hidden = false; });
  } else askPassword();
}

async function signedIn(account, password) {
  Object.assign(state, { username: account.username, twoStep: account.twoStep, twoStepRequired: account.twoStepRequired });
  $('#who').textContent = account.username;
  if (account.twoStepRequired && !account.twoStep) {
    renderId += 1;
    document.body.classList.add('signed-out');
    put(main, html`<div class="card form auth"><img src="/logo.png" alt="3DHatch"><div data-two-step></div><button type="button" class="link" data-act="sign-out">Sign out</button></div>`);
    twoStepSetup($('[data-two-step]', main), {
      password,
      intro: 'The app is on the internet, so signing in also needs a code from your phone. This keeps your records safe even if someone learns your password.',
      onDone: () => signedIn({ ...account, twoStep: true }),
    });
    return;
  }
  put(main, '');
  document.body.classList.remove('signed-out');
  await render();
}

async function start() {
  try {
    const account = await api('GET', '/api/session');
    if (account.username) await signedIn(account);
    else signInPage('', { setup: account.setupNeeded, needSetupCode: account.setupCode });
  } catch (err) {
    put(main, html`<div class="card empty"><h2>3DHatch could not open</h2><p>${err.message}</p>
      <p>If the app was just updated, stop it and start it again.</p><button data-act="restart">Try again</button></div>`);
  }
}

/* ---------- Shared actions and routing ---------- */

function confirmDialog({ title, body, yes, action }) {
  openDialog(html`<div class="form"><h2 style="margin:0">${title}</h2><p>${body}</p>${errorBox}
    <div class="foot"><button data-close autofocus>Go back</button><button class="danger" data-yes>${yes}</button></div></div>`);
  $('[data-yes]', dialog).addEventListener('click', (e) => submit(dialog, e.target, action));
}

const actions = {
  'new-product': () => productDialog(),
  'edit-product': (id) => productDialog(findProduct(id)),
  stock: (id) => stockDialog(findProduct(id)),
  print: () => window.print(),
  'new-order': () => orderDialog(),
  'approve-request': (id) => orderDialog(null, { request: state.requests.find((r) => r.id === id) }),
  'reject-request': (id) => rejectDialog(state.requests.find((r) => r.id === id)),
  'edit-order': (id) => orderDialog(id),
  'view-order': (id) => orderDetails(id),
  'complete-order': (id) => completeOrderDialog(id),
  'order-receipt': async (id) => showReceipt((await api('GET', `/api/sales?q=${id}`)).find((s) => s.id === id)),
  'order-status': async (id, button) => {
    button.disabled = true;
    try {
      const o = await api('POST', `/api/orders/${id}/status`, { status: button.dataset.status });
      if (dialog.open) dialog.close();
      await render();
      toast(`Order ${saleNo(id)} is now ${STATUS[o.status].toLowerCase()}`);
    } finally { button.disabled = false; }
  },
  'cancel-order': (id) => confirmDialog({
    title: `Cancel order ${saleNo(id)}?`, yes: 'Cancel order',
    body: 'It moves to your cancelled orders, where you can reopen it. If the customer already paid something, remember to return it.',
    action: async () => { await api('POST', `/api/orders/${id}/status`, { status: 'cancelled' }); dialog.close(); await render(); toast('Order cancelled'); },
  }),
  restart: () => start(),
  'two-step': () => {
    openDialog(html`<div data-two-step></div>`);
    twoStepSetup($('[data-two-step]', dialog), {
      intro: state.twoStep ? 'This replaces your current phone and recovery codes.' : '',
      onCancel: () => dialog.close(),
      onDone: async () => { state.twoStep = true; dialog.close(); await render(); toast('Two-step sign-in is on'); },
    });
  },
  'two-step-off': () => {
    openDialog(html`<form class="form" id="two-step-off"><h2 style="margin:0">Turn off two-step sign-in?</h2>
      <p>Anyone who knows your password could then sign in without your phone.</p>
      ${passwordField('Your password', 'confirm', 'current-password')}${errorBox}
      <div class="foot"><button type="button" data-close>Cancel</button><button class="danger" type="submit">Turn off</button></div></form>`);
    const form = $('#two-step-off');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit(form, $('[type=submit]', form), async () => {
        await api('POST', '/api/two-step/stop', { password: form.elements.confirm.value });
        state.twoStep = false;
        dialog.close();
        await render();
        toast('Two-step sign-in is off');
      });
    });
  },
  'sign-out': async () => { await api('POST', '/api/logout', {}); location.reload(); },
  'show-password': (_, button) => {
    const input = document.getElementById(button.dataset.for);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? 'Hide' : 'Show';
    button.setAttribute('aria-pressed', show);
  },
  'view-sale': (id) => showReceipt(state.sales.find((s) => s.id === id)),
  void: (id) => confirmDialog({
    title: `Void sale ${saleNo(id)}?`, yes: 'Void sale',
    body: 'The items go back into stock and the sale no longer counts in your totals. This cannot be undone.',
    action: async () => { await api('POST', `/api/sales/${id}/void`, {}); dialog.close(); await render(); toast('Sale voided and stock returned'); },
  }),
  archive: (id) => confirmDialog({
    title: `Remove ${findProduct(id).name}?`, yes: 'Remove item',
    body: 'It will no longer appear in your inventory or in new sales. Past sales are kept, and you can restore it under Removed items.',
    action: async () => { await api('POST', `/api/products/${id}/archive`, { archived: true }); dialog.close(); await render(); toast('Item removed'); },
  }),
  restore: async (id) => { await api('POST', `/api/products/${id}/archive`, { archived: false }); await render(); toast('Item restored'); },
};
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  try { await actions[el.dataset.act](Number(el.dataset.id), el); } catch (err) { toast(err.message); }
});

const views = { dashboard: dashboardView, sell: sellView, orders: ordersView, inventory: inventoryView, settings: settingsView };
let renderId = 0;
async function render() {
  const mine = ++renderId;
  if (location.hash === '#sales') history.replaceState(null, '', '#orders/sales'); // old bookmarks
  const [page, tab] = location.hash.slice(1).split('/');
  const name = Object.hasOwn(views, page) ? page : 'dashboard';
  for (const a of document.querySelectorAll('.side nav a')) {
    if (a.hash === `#${name === 'sell' ? 'orders' : name}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  try {
    if (!state.settings.currency) state.settings = await api('GET', '/api/settings');
    const view = await views[name](tab);
    if (mine !== renderId) return; // the user has moved to another page
    put(main, view.content);
    await view.mount?.();
  } catch (err) {
    if (mine !== renderId) return;
    put(main, html`<div class="card empty"><h2>Could not load this page</h2><p>${err.message}</p><button data-act="retry">Try again</button></div>`);
  }
}
actions.retry = render;
window.addEventListener('hashchange', async () => {
  if ($('#auth')) return;
  if (dialog.open) dialog.close();
  await render();
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
});
start();
