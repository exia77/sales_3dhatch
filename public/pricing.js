'use strict';
// Bulk prices: an item can cost less each when a customer buys more of it, like "5+ pcs, ₱139 each".
// The same file runs in the browser (as window.Pricing) and on the server (with require), so both always agree.
(function (root) {
  // An item's bulk prices, fewest pieces first: [{ min, price }]. The database keeps them as JSON text.
  function tiers(p) {
    let list = p.bulk_prices ?? [];
    if (typeof list === 'string') {
      try { list = list ? JSON.parse(list) : []; } catch { list = []; }
    }
    return Array.isArray(list) ? [...list].sort((a, b) => a.min - b.min) : [];
  }

  // The price of one piece when `pieces` of this design are bought. An item with no price yet stays at no price.
  function unitPrice(p, pieces) {
    let price = p.price;
    if (!price) return price;
    for (const t of tiers(p)) if (pieces >= t.min) price = t.price;
    return price;
  }

  // Pieces of the same design count together, whatever their colour: each colour is its own item with the same name.
  const design = (p) => String(p.name).trim().toLowerCase();

  // lines: [{ product, qty }]. Returns a function giving the number of pieces of a product's design.
  function piecesOf(lines) {
    const total = new Map();
    for (const { product, qty } of lines) {
      if (product) total.set(design(product), (total.get(design(product)) ?? 0) + (Number(qty) || 0));
    }
    return (p) => total.get(design(p)) ?? 0;
  }

  const api = { tiers, unitPrice, piecesOf };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Pricing = api;
})(this);
