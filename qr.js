'use strict';
// Draws a QR code (byte mode, error level L, versions 1 to 6: up to 134 characters).
// Kept in the app so the two-step secret is never sent to an outside QR service.
const TOTAL = [0, 26, 44, 70, 100, 134, 172];
const ECC = [0, 7, 10, 15, 20, 26, 18];
const BLOCKS = [0, 1, 1, 1, 1, 1, 2];

function multiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = ((z << 1) ^ ((z >>> 7) * 0x11d)) ^ (((y >>> i) & 1) * x);
  return z;
}

function errorCodes(data, degree) {
  const divisor = Array(degree).fill(0);
  divisor[degree - 1] = 1;
  for (let i = 0, root = 1; i < degree; i++, root = multiply(root, 2)) {
    for (let j = 0; j < degree; j++) divisor[j] = multiply(divisor[j], root) ^ (divisor[j + 1] ?? 0);
  }
  const rest = Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift();
    rest.push(0);
    divisor.forEach((d, i) => { rest[i] ^= multiply(d, factor); });
  }
  return rest;
}

function codewords(bytes, version) {
  const capacity = TOTAL[version] - ECC[version] * BLOCKS[version];
  let bits = '0100' + bytes.length.toString(2).padStart(8, '0') + [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  bits += '0'.repeat(Math.min(4, capacity * 8 - bits.length));
  bits += '0'.repeat((8 - (bits.length % 8)) % 8);
  const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  const size = capacity / BLOCKS[version];
  const blocks = Array.from({ length: BLOCKS[version] }, (_, i) => data.slice(i * size, (i + 1) * size));
  const codes = blocks.map((b) => errorCodes(b, ECC[version]));
  const weave = (lists) => lists[0].flatMap((_, i) => lists.map((l) => l[i]));
  return [...weave(blocks), ...weave(codes)];
}

const MASKS = [
  (x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

function draw(words, version, mask) {
  const size = 17 + 4 * version;
  const grid = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, on) => { if (grid[y]?.[x] !== undefined) grid[y][x] = Boolean(on); };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, ring !== 2 && ring !== 4);
    }
  }
  if (version > 1) {
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(size - 7 + dx, size - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const info = (1 << 3) | mask;
  let rest = info;
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
  const format = ((info << 10) | rest) ^ 0x5412;
  const bit = (i) => (format >>> i) & 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);

  let n = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (grid[y][x] !== null) continue;
        const on = n < words.length * 8 && ((words[n >>> 3] >>> (7 - (n & 7))) & 1) === 1;
        grid[y][x] = on !== (MASKS[mask](x, y) === 0);
        n += 1;
      }
    }
  }
  return grid;
}

// Long runs and solid squares are harder to scan, so the mask with the fewest is used.
function penalty(grid) {
  let score = 0;
  const size = grid.length;
  for (const cell of [(a, b) => grid[a][b], (a, b) => grid[b][a]]) {
    for (let a = 0; a < size; a++) {
      for (let b = 1, run = 1; b <= size; b++) {
        if (b < size && cell(a, b) === cell(a, b - 1)) run += 1;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
    }
  }
  for (let y = 1; y < size; y++) for (let x = 1; x < size; x++) {
    if (grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) score += 3;
  }
  return score;
}

// Returns the width in squares and an SVG path of the dark ones.
function qrCode(text) {
  const bytes = Buffer.from(text, 'utf8');
  const version = [1, 2, 3, 4, 5, 6].find((v) => bytes.length + 2 <= TOTAL[v] - ECC[v] * BLOCKS[v]);
  if (!version) throw new Error('Text is too long for a QR code.');
  const words = codewords(bytes, version);
  const best = MASKS.map((_, mask) => draw(words, version, mask)).sort((a, b) => penalty(a) - penalty(b))[0];
  const path = best.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return { size: best.length, path };
}

module.exports = { qrCode };
