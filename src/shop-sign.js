import { shopQr } from './shop-sign-qr.js';
import { textWidth, unicodePdf } from './unicode-pdf.js';

// Artwork units follow the counter design. The actual sign is 130 × 281.33 mm,
// leaving room on A4. The black QR area is 74 mm, plus 4 white modules per edge.
const W = 780,
  H = 1688,
  scale = (130 * 72) / 25.4 / W;
const YELLOW = '#ffde58',
  INK = '#141414',
  WHITE = '#ffffff';
const rgb = (hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(4)).join(' ');
const xml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const fixed = (n) => Math.round(n * 1000) / 1000;

// Both formats draw the same paths. In particular no resampling, anti-aliased
// squares or external image references can change the printed QR.
function canvas(encode) {
  const commands = [];
  function rect(x, y, w, h, r, color) {
    if (!encode) {
      commands.push(
        '<rect x="' +
          x +
          '" y="' +
          y +
          '" width="' +
          w +
          '" height="' +
          h +
          '" rx="' +
          r +
          '" fill="' +
          color +
          '"/>',
      );
      return;
    }
    const k = r * 0.552285;
    const x1 = x + w,
      y1 = y + h;
    const path = r
      ? [
          [x + r, y, 'm'],
          [x1 - r, y, 'l'],
          [x1 - r + k, y, x1, y + r - k, x1, y + r, 'c'],
          [x1, y1 - r, 'l'],
          [x1, y1 - r + k, x1 - r + k, y1, x1 - r, y1, 'c'],
          [x + r, y1, 'l'],
          [x + r - k, y1, x, y1 - r + k, x, y1 - r, 'c'],
          [x, y + r, 'l'],
          [x, y + r - k, x + r - k, y, x + r, y, 'c'],
        ]
          .map((row) => row.join(' '))
          .join(' ')
      : [x, y, w, h, 're'].join(' ');
    commands.push(rgb(color) + ' rg ' + path + ' f');
  }
  function label(text, x, y, size, maxWidth, color = INK, weight = 0, align = 'start', outline = color) {
    const measured = textWidth(text);
    const font = fixed(Math.min(size, maxWidth / (measured || 1)));
    const width = fixed(measured * font);
    const left = fixed(x - (align === 'center' ? width / 2 : align === 'end' ? width : 0));
    if (encode) {
      commands.push(
        'q ' +
          rgb(color) +
          ' rg ' +
          rgb(outline) +
          ' RG ' +
          weight +
          ' w 1 j BT /F1 ' +
          font +
          ' Tf ' +
          (weight ? 2 : 0) +
          ' Tr 1 0 0 -1 ' +
          left +
          ' ' +
          y +
          ' Tm <' +
          encode(text) +
          '> Tj ET Q',
      );
    } else {
      commands.push(
        '<text x="' +
          left +
          '" y="' +
          y +
          '" font-family="DejaVu Sans, sans-serif" font-size="' +
          font +
          '" textLength="' +
          width +
          '" lengthAdjust="spacingAndGlyphs" fill="' +
          color +
          '" stroke="' +
          outline +
          '" stroke-width="' +
          weight +
          '" stroke-linejoin="round">' +
          xml(text) +
          '</text>',
      );
    }
  }
  function symbol(code, x, y) {
    const grid = shopQr(code);
    rect(x, y, 540, 540, 28, WHITE);
    for (let row = 0; row < 37; row++) {
      for (let col = 0; col < 37;) {
        if (!grid[row][col]) {
          col++;
          continue;
        }
        const start = col;
        while (grid[row][col]) col++;
        rect(x + 48 + 12 * start, y + 48 + 12 * row, 12 * (col - start), 12, 0, INK);
      }
    }
    // Nine dots cover only the centre data area, clear of every locator.
    rect(x + 228, y + 228, 84, 84, 16, YELLOW);
    for (let j = 0; j < 3; j++)
      for (let i = 0; i < 3; i++) rect(x + 239 + 22 * i, y + 239 + 22 * j, 18, 18, 9, INK);
  }
  return { commands, rect, label, symbol };
}

function artwork({ code, shopName }, encode) {
  const { commands, rect, label, symbol } = canvas(encode);
  const name =
    String(shopName ?? '')
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .trim() || 'Print shop';
  if (encode) commands.push('q ' + scale + ' 0 0 -' + scale + ' 0 ' + H * scale + ' cm');
  rect(0, 0, W, H, 0, YELLOW);
  label('GRID', 56, 113, 54, 150, INK, 4);
  label('GO', 203, 113, 54, 100, YELLOW, 3.5, 'start', INK);
  rect(480, 64, 244, 60, 30, INK);
  label('Official partner', 602, 103, 24, 198, YELLOW, 1, 'center');
  for (const [i, word] of ['Scan.', 'Print.', 'Done.'].entries()) label(word, 56, 276 + i * 118, 111, 338, INK, 8);
  rect(108, 688, 564, 564, 55, INK);
  rect(116, 696, 548, 548, 47, WHITE);
  symbol(code, 120, 700);
  rect(56, 1298, 668, 92, 39, INK);
  const twoLines = textWidth(name) * 24 > 380;
  if (twoLines) {
    const chars = [...name];
    let at = Math.floor(chars.length / 2);
    for (let offset = 0; offset < chars.length / 5; offset++) {
      if (chars[at + offset] === ' ') {
        at += offset;
        break;
      }
      if (chars[at - offset] === ' ') {
        at -= offset;
        break;
      }
    }
    label(chars.slice(0, at).join('').trim(), 86, 1338, 25, 380, WHITE, 1);
    label(chars.slice(at).join('').trim(), 86, 1367, 25, 380, WHITE, 1);
  } else label(name, 86, 1356, 33, 380, WHITE, 1.6);
  label(code, 694, 1356, 37, 201, YELLOW, 2, 'end');
  label('See prices, order and pay on your phone.', 390, 1451, 29, 658, INK, 1, 'center');
  label('No app yet? The same code gets it for you.', 390, 1496, 29, 658, INK, 1, 'center');
  if (encode) commands.push('Q');
  return commands;
}

const svg = (commands, w, h) =>
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      fixed(w / 6) +
      'mm" height="' +
      fixed(h / 6) +
      'mm" viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '">' +
      commands.join('') +
      '</svg>',
  );

export function shopSignSvg(row) {
  return svg(artwork(row), W, H);
}
export function shopSignPdf(rows) {
  return unicodePdf((encode) => rows.map((row) => artwork(row, encode)), W * scale, H * scale);
}
export function shopQrSvg(code) {
  const { commands, symbol } = canvas();
  symbol(code, 0, 0);
  return svg(commands, 540, 540);
}
