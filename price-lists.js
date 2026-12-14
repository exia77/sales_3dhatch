'use strict';
// The bulk prices on the shop's price lists (the pictures in the discounts folder). The app adds them to the
// matching items in Inventory once, the first time it starts with them. After that they are edited in Inventory.

// "pieces: price" means that many pieces or more, at that price each, in pesos.
// match: words an item's name and colour must all have; not: words it must not have.
const PRICE_LISTS = [
  { list: 'Pickleball Katinko Holder Keychain (3g)', match: ['katinko', 'pickleball'],
    tiers: { 3: 155, 5: 149, 10: 145, 20: 139, 50: 129 } },
  { list: 'Katinko Roll-On Case (10ml)', match: ['katinko', 'roll'], not: ['pickleball'],
    tiers: { 3: 179, 5: 168, 10: 159, 20: 149, 50: 139 } },
  { list: 'Katinko Holder (10g)', match: ['katinko', '10g'], not: ['pickleball', 'roll'],
    tiers: { 3: 159, 6: 152, 12: 145 } },
  { list: 'Katinko Holder (3g)', match: ['katinko', '3g'], not: ['pickleball', 'roll'],
    tiers: { 3: 139, 6: 135, 12: 129, 20: 119, 50: 109 } },
  { list: 'Christmas Coffee Cups', match: ['coffee'],
    tiers: { 3: 109, 5: 105, 10: 99, 20: 95, 50: 89 } },
  { list: 'Christmas Drink Choco Mallows', match: ['mallow'],
    tiers: { 5: 139, 10: 129, 20: 119, 50: 109 } },
  { list: 'Fluffy Tails Keychains', match: ['fluffy'],
    tiers: { 5: 139, 10: 129, 20: 119, 50: 109 } },
  { list: 'Gingerbread Christmas Clicker', match: ['gingerbread'],
    tiers: { 5: 139, 10: 129, 20: 119, 50: 109 } },
  { list: 'Santa Keychain', match: ['santa'],
    tiers: { 5: 149, 10: 139, 20: 129, 50: 119 } },
  { list: 'Dragon Egg Clicker', match: ['dragon', 'egg'],
    tiers: { 5: 149, 10: 139, 20: 129, 50: 119 } },
];

// Raise this when PRICE_LISTS changes, to add the new lists to items that have no bulk prices yet.
const VERSION = '1';
const KEY = 'priceListsAdded';

const words = (p) => `${p.name} ${p.color}`.toLowerCase().replace(/\s+/g, '');
const matches = (p, l) => l.match.every((w) => words(p).includes(w)) && !(l.not ?? []).some((w) => words(p).includes(w));
const tiersOf = (l) => Object.entries(l.tiers).map(([min, price]) => ({ min: Number(min), price: price * 100 }));

// Gives each item that is sold, has a price and has no bulk prices yet the bulk prices of the one list it matches.
// Items whose price is lower than a list's bulk prices, or that match more than one list, are left alone.
async function addPriceLists(db) {
  const done = await db.get('SELECT value FROM settings WHERE key = ?', KEY);
  if (done?.value === VERSION) return [];
  const added = [];
  await db.tx(async (q) => {
    const items = await q.all("SELECT id, name, color, price FROM products WHERE for_sale = 1 AND custom = 0 AND archived = 0 AND bulk_prices = '' AND price > 0");
    for (const p of items) {
      const lists = PRICE_LISTS.filter((l) => matches(p, l));
      if (lists.length !== 1) continue;
      const tiers = tiersOf(lists[0]);
      if (tiers[0].price > p.price) continue;
      await q.run('UPDATE products SET bulk_prices = ? WHERE id = ?', JSON.stringify(tiers), p.id);
      added.push(p.name);
    }
    await q.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', KEY, VERSION);
  });
  return added;
}

module.exports = { PRICE_LISTS, addPriceLists };
