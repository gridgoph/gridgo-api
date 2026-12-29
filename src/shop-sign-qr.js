// The sign has exactly one payload shape. A fixed version keeps the module size,
// logo and quiet zone stable across exports. QR Model 2, version 5, level H:
// 37 × 37 modules, 46 data words and four blocks with 22 parity words each.
const SIZE = 37;
const PARITY = 22;

export function shopLink(code) {
  if (!/^[A-Z]{2}-[0-9]{4}$/.test(code)) throw new TypeError('Invalid shop code');
  return 'https://gridgo.talasora.com/s/' + code;
}

function multiply(x, y) {
  let value = 0;
  while (y) {
    if (y & 1) value ^= x;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
    y >>>= 1;
  }
  return value;
}

function generator() {
  let polynomial = [1];
  let root = 1;
  for (let i = 0; i < PARITY; i++) {
    const next = [...polynomial, 0];
    polynomial.forEach((term, index) => {
      next[index + 1] ^= multiply(term, root);
    });
    polynomial = next;
    root = multiply(root, 2);
  }
  return polynomial.slice(1);
}

const terms = generator();
function parity(block) {
  const result = new Uint8Array(PARITY);
  for (const word of block) {
    const factor = result[0] ^ word;
    result.copyWithin(0, 1);
    result[PARITY - 1] = 0;
    for (let i = 0; i < PARITY; i++) result[i] ^= multiply(terms[i], factor);
  }
  return result;
}

function words(url) {
  const payload = Buffer.from(url, 'ascii');
  if (payload.length > 44) throw new RangeError('Link too long for a shop sign');
  // Byte mode (0100), 8-bit length, ASCII bytes, 4-bit terminator.
  const data = [0x40 | (payload.length >>> 4)];
  let high = payload.length << 4;
  for (const byte of payload) {
    data.push((high & 240) | (byte >>> 4));
    high = byte << 4;
  }
  data.push(high & 240);
  for (let i = 0; data.length < 46; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = [data.slice(0, 11), data.slice(11, 22), data.slice(22, 34), data.slice(34)];
  const result = [];
  for (const rows of [blocks, blocks.map(parity)]) {
    for (let i = 0; i < rows.at(-1).length; i++) {
      for (const row of rows) if (i < row.length) result.push(row[i]);
    }
  }
  return result;
}

function layout() {
  const grid = Array.from({ length: SIZE }, () => Array(SIZE).fill(null));
  const square = (x, y, radius, on) => {
    for (let dy = -radius; dy <= radius; dy++)
      for (let dx = -radius; dx <= radius; dx++) {
        if (grid[y + dy] && x + dx >= 0 && x + dx < SIZE) {
          grid[y + dy][x + dx] = on(Math.max(Math.abs(dx), Math.abs(dy)));
        }
      }
  };
  for (let i = 0; i < SIZE; i++) grid[i][6] = grid[6][i] = i % 2 === 0;
  for (const [x, y] of [
    [3, 3],
    [33, 3],
    [3, 33],
  ])
    square(x, y, 4, (d) => d !== 2 && d !== 4);
  square(30, 30, 2, (d) => d !== 1);
  // Level H, mask 6, both copies of the format information.
  const format = (i) => Boolean(0x0d0c & (1 << i));
  for (let i = 0; i < 15; i++) {
    if (i < 8) grid[8][36 - i] = format(i);
    else grid[22 + i][8] = format(i);
    if (i <= 7) grid[i < 6 ? i : i + 1][8] = format(i);
    else grid[8][i === 8 ? 7 : 14 - i] = format(i);
  }
  grid[29][8] = true;
  return grid;
}

export function shopQr(code) {
  const bytes = words(shopLink(code));
  const grid = layout();
  let index = 0,
    upwards = true;
  for (let right = SIZE - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < SIZE; i++) {
      const y = upwards ? SIZE - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue;
        const bit = (bytes[index >>> 3] || 0) & (128 >>> (index % 8));
        const mask = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
        grid[y][x] = Boolean(bit) !== mask;
        index++;
      }
    }
    upwards = !upwards;
  }
  return grid;
}
