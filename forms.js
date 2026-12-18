'use strict';
// Order requests from a Google Form. A Google Apps Script in the shop's own Google account (google-form/Code.gs)
// sends each answer here, then asks which emails the customers are owed, and sends them from the shop's Gmail.
// It proves itself with FORMS_SECRET. Nothing becomes an order until the shop approves it in the app. See GOOGLE-FORM.md.

const crypto = require('node:crypto');
const { AppError } = require('./errors');
const { readDay } = require('./order-text');
const { localDay } = require('./store');

const MIN_SECRET = 32;
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
const orderNo = (id) => `#${String(id).padStart(4, '0')}`;
const clip = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const digest = (value) => crypto.createHash('sha256').update(value).digest();
// Paragraphs of lines. Empty lines and paragraphs are left out.
const email = (...paragraphs) => paragraphs.map((p) => p.filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
const longDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'UTC', weekday: 'short', month: 'long', day: 'numeric' });

function createForms(store, { secret, now = () => new Date() }) {
  const allowed = (header) => {
    const m = /^Bearer (.+)$/.exec(header ?? '');
    return Boolean(m) && crypto.timingSafeEqual(digest(m[1]), digest(secret));
  };

  // One answer to the form. Returns the request to save, or why it cannot be.
  function request(answer, today) {
    if (!answer || typeof answer !== 'object') return { problem: 'not an answer' };
    const ref = clip(answer.id, 200);
    const customer = clip(answer.customer, 120);
    const items = clip(answer.items, 1000);
    if (!ref) return { problem: 'no response id' };
    if (!customer || !items) return { ref, problem: 'no name or no items' };
    const submitted = new Date(answer.submitted);
    let note = clip(answer.note, 800);
    // A date question gives 2026-12-20. Anything else that cannot be read as a date is kept in the note.
    const dueText = clip(answer.due, 40);
    const due = dueText ? readDay(dueText, today) : '';
    if (dueText && !due) note = [note, `Needed by: ${dueText}`].filter(Boolean).join('\n');
    const email = clip(answer.email, 200);
    return {
      ref,
      submitted_at: (Number.isNaN(submitted.getTime()) || submitted > now() ? now() : submitted).toISOString(),
      customer,
      phone: clip(answer.phone, 60),
      email: EMAIL.test(email) ? email : '',
      items,
      delivery: clip(answer.delivery, 200),
      due: due ?? '',
      note,
    };
  }

  async function receive(body) {
    const list = body?.responses;
    if (!Array.isArray(list) || list.length > 50) throw new AppError(400, 'Send up to 50 responses at a time.');
    const today = localDay(now());
    const read = list.map((a) => request(a, today));
    const added = await store.addRequests(read.filter((r) => !r.problem));
    return { added, skipped: read.filter((r) => r.problem).map(({ ref = '', problem }) => ({ ref, problem })) };
  }

  async function money() {
    const { currency } = await store.settings();
    const format = new Intl.NumberFormat('en-PH', { style: 'currency', currency });
    return (cents) => format.format(cents / 100);
  }

  // The email for one request: that it arrived, or what the shop decided.
  async function message(r, { shopName }, format) {
    const hello = [`Hi ${r.customer},`];
    const bye = ['Thank you,', shopName];
    const asked = ['You asked for:', r.items];
    if (r.status === 'pending') {
      return {
        kind: 'received',
        subject: `${shopName}: we got your order request`,
        body: email(hello, ['Thank you for your order request. We will check it and email you again once it is confirmed.'],
          asked, [r.due && `Needed by: ${longDay(r.due)}`, r.delivery && `Pickup or delivery: ${r.delivery}`], bye),
      };
    }
    if (r.status === 'rejected') {
      return {
        kind: 'decided',
        subject: `${shopName}: about your order request`,
        body: email(hello, ['Sorry, we cannot take your order request this time.'], [r.reason], asked, bye),
      };
    }
    const o = await store.order(r.order_id);
    const toSet = o.items.some((i) => i.price === 0);
    const left = o.total - o.paid;
    return {
      kind: 'decided',
      subject: `${shopName}: order ${orderNo(o.id)} confirmed`,
      body: email(hello, [`Your order ${orderNo(o.id)} is confirmed.`],
        [
          ...o.items.map((i) => `${i.qty} × ${i.name}: ${i.price === 0 ? 'price to follow' : format(i.qty * i.price)}`),
          o.discount > 0 && `Discount: −${format(o.discount)}`,
          `${toSet ? 'Total so far' : 'Total'}: ${format(o.total)}`,
          o.paid > 0 && `Paid: ${format(o.paid)}`,
          !toSet && left > 0 && `Left to pay: ${format(left)}`,
        ],
        [o.due && `Needed by: ${longDay(o.due)}`, o.delivery && `Pickup or delivery: ${o.delivery}`],
        bye),
    };
  }

  // The emails customers are owed. The script sends them, then says which went out.
  async function mail() {
    const settings = await store.settings();
    const format = await money();
    const rows = await store.requestMail();
    const messages = [];
    for (const r of rows) messages.push({ id: r.id, to: r.email, ...(await message(r, settings, format)) });
    return { shopName: settings.shopName, messages };
  }

  async function sent(body) {
    const list = body?.sent;
    if (!Array.isArray(list) || list.length > 100) throw new AppError(400, 'Send the list of emails that went out.');
    const valid = list.filter((s) => Number.isInteger(s?.id) && ['received', 'decided'].includes(s.kind));
    await store.requestMailed(valid);
    return { marked: valid.length };
  }

  return { allowed, receive, mail, sent };
}

// The form connects only when FORMS_SECRET is set, and long enough that it cannot be guessed.
function formsFromEnv(store, env, log) {
  const secret = env.FORMS_SECRET;
  if (!secret) return null;
  if (secret.length < MIN_SECRET) {
    log(`The Google Form is off: FORMS_SECRET must be at least ${MIN_SECRET} characters. See GOOGLE-FORM.md.`);
    return null;
  }
  return createForms(store, { secret });
}

module.exports = { createForms, formsFromEnv };
