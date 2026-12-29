import { textWidth, unicodePdf } from './unicode-pdf.js';

const clean = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');

export function statementPdf(statement, pesos) {
  return unicodePdf(encode => statementPages(statement, pesos, encode));
}

function statementPages(statement, pesos, encode) {
  const pages = [[]];
  let y = 792;
  const line = (value, size = 10, color = '0.12 0.17 0.23') => {
    const text = clean(value);
    // Wrap by actual font advance, including long unbroken IDs.
    let part = '', advance = 0;
    for (const char of text) {
      const next = textWidth(char) * size;
      if (advance + next > 499 && part) { draw(part, size, color); part = ''; advance = 0; }
      part += char; advance += next;
    }
    draw(part, size, color);
  };
  const header = () => {
    draw(statement.title ? 'GRIDGO | Event statement' : 'GRIDGO | Organization statement', 18);
    draw('Not a tax document. Official receipts are issued separately.', 10, '0.5 0.2 0.1');
    if (statement.title) line(`${statement.title} | ${statement.month} | Asia/Manila | PHP`, 10);
    else draw(`${statement.period.from} to ${statement.period.to} | Asia/Manila | PHP`, 10);
    y -= 10;
  };
  const draw = (text, size = 10, color = '0.12 0.17 0.23') => {
    if (y < 58) { pages.push([]); y = 792; header(); }
    pages.at(-1).push(`${color} rg BT /F1 ${size} Tf 1 0 0 1 48 ${y} Tm <${encode(text)}> Tj ET`);
    y -= size + 6;
  };
  header();
  line(`Total spend: PHP ${pesos(statement.totalSpendMinor)}`, 14);
  line(`Closed orders: ${statement.orderCount}    Discount earned: PHP ${pesos(statement.discountEarnedMinor)}`, 11);
  y -= 12;
  if (!statement.orders.length) line(statement.title ? 'No closed orders in this event.' : 'No closed orders in this period.');
  for (const row of statement.orders) {
    if (y < 165) { pages.push([]); y = 792; header(); }
    line(`${row.date} | ${row.orderId}`, 11);
    line(`Product: ${row.product || '-'}`);
    line(`Amount: PHP ${pesos(row.amountMinor)}    Discount: PHP ${pesos(row.organizationDiscountMinor)}`);
    line(`Invoice: ${row.invoiceNumber || '-'}`);
    line(`Officer of record: ${row.officerOfRecord || ''}`);
    y -= 12;
  }
  pages.forEach((commands, index) => commands.push(`0.4 0.4 0.4 rg BT /F1 9 Tf 1 0 0 1 48 30 Tm <${encode(`Page ${index + 1} of ${pages.length}`)}> Tj ET`));
  return pages;
}
