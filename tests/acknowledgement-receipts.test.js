import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acknowledgementSnapshot, acknowledgementPdf, activeAcknowledgementHandover, ACKNOWLEDGEMENT_NOTE } from '../src/acknowledgement-receipts.js';
import { cargoSummaryFor, pickupCountItemsFor, publicOrderFor } from '../src/operational-model.js';
import { assignmentTime } from '../src/rider-tracking.js';

function fixture(lines = [5005, 5005]) {
  const principal = lines.reduce((a, b) => a + b, 0);
  const fee = Math.floor((principal * 1000 + 5000) / 10000);
  const order = { id: 'order', clientId: 'client', fulfillmentMode: 'delivery', state: 'out_for_delivery',
    supplierSubtotalMinor: principal, serviceFeeMinor: fee, serviceFeeRateBps: 1000,
    deliveryFeeMinor: 5000, totalMinor: principal + fee + 5000,
    payments: { initial: { method: 'qr_manual', reference: 'QR-123', amountMinor: principal + fee + 5000, status: 'confirmed' },
      final_online: { method: 'qr_manual', amountMinor: 0, status: 'not_required' } } };
  const snapshot = { ...order, itemSubtotalMinor: principal,
    lines: lines.map((amountMinor, i) => ({ id: `line${i}`, itemName: `Item ${i}`, quantity: 1, unitPriceMinor: amountMinor, amountMinor })) };
  return { order, store: { users: [{ id: 'client', name: 'Client name' }], orderInvoices: [{ orderId: order.id, snapshot }] } };
}
const at = '2026-10-21T01:00:00.000Z';
test('receipt access requires current-assignment arrival and an unfinished door handover', () => {
  const rider = { id: 'rider', role: 'rider' };
  const order = { id: 'order', riderId: 'rider', fulfillmentMode: 'delivery', state: 'out_for_delivery', riderAssignedAt: at,
    riderProgress: { riderId: 'rider', assignedAt: at, events: { arrived: at } } };
  assert.equal(activeAcknowledgementHandover(order, rider), true);
  for (const patch of [
    { fulfillmentMode: 'pickup' }, { state: 'rider_assigned' }, { state: 'completed' }, { state: 'cancelled' },
    { state: 'issue_window_open' }, { riderId: 'other' }, { riderAssignedAt: '2026-10-21T02:00:00.000Z' },
    { riderProgress: null }, { deliveryEvidence: { recordedAt: at } }, { handover: { consumedAt: at } },
    { riderProgress: { riderId: 'rider', assignedAt: at, events: {} } },
  ]) assert.equal(Boolean(activeAcknowledgementHandover({ ...order, ...patch }, rider)), false);
  assert.equal(activeAcknowledgementHandover(order, { id: 'other', role: 'rider' }), false);
  assert.equal(activeAcknowledgementHandover(order, { id: 'rider', role: 'client' }), false);
});
test('ordinary rider projections never inline receipt or billing even inside the authorized handover window', () => {
  const { store, order } = fixture();
  Object.assign(order, { riderId: 'rider', acknowledgementReceipt: { grandTotalMinor: 16011 },
    clientItemSubtotalMinor: 11011, grandTotalMinor: 16011, supplementalTotalMinor: 50, totalIncludingSupplementsMinor: 16061,
    riderProgress: { riderId: 'rider', assignedAt: null, events: { arrived: at } } });
  for (const state of ['rider_assigned', 'out_for_delivery', 'issue_window_open', 'completed', 'cancelled']) {
    const view = publicOrderFor({ ...order, state }, { id: 'rider', role: 'rider' }, store);
    for (const key of ['acknowledgementReceipt', 'clientItemSubtotalMinor', 'grandTotalMinor', 'totalMinor', 'supplementalTotalMinor', 'totalIncludingSupplementsMinor']) {
      assert.equal(view[key], undefined, `${state}.${key}`);
    }
    assert.deepEqual(view.payments, { initial: { status: 'confirmed' }, final_online: { status: 'not_required' } });
  }
});
test('receipt preserves client line amounts, original total and bounded signed rounding adjustment', () => {
  const { store, order } = fixture();
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines.map(l => l.subtotalMinor), [5506, 5506]);
  assert.equal(receipt.grandTotalMinor, 16011);
  assert.equal(receipt.roundingAdjustmentMinor, -1);
  assert.equal(receipt.deliveryFeeMinor, 5000);
  assert.equal(receipt.issuedTo, 'Client name');
  assert.equal(receipt.note, ACKNOWLEDGEMENT_NOTE);
  assert.deepEqual(receipt.payments, [{ code: 'initial', type: 'digital', method: 'qr_manual', reference: 'QR-123', amountMinor: 16011, amountReceivedMinor: null, changeMinor: null }]);
  assert.equal(JSON.stringify(receipt).includes('supplier'), false);
});
test('single line, discounts and zero rounding retain exact checkout money', () => {
  const { store, order } = fixture([10000]);
  Object.assign(order, { organizationDiscountMinor: 500, voucherDiscountMinor: 100, totalMinor: 15400 });
  order.payments.initial.amountMinor = 15400;
  Object.assign(store.orderInvoices[0].snapshot, { organizationDiscountMinor: 500, voucherDiscountMinor: 100, totalMinor: 15400 });
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.equal(receipt.roundingAdjustmentMinor, 0);
  assert.equal(receipt.organizationDiscountMinor, 500);
  assert.equal(receipt.voucherDiscountMinor, 100);
  assert.equal(receipt.grandTotalMinor, 15400);
});
test('basket receipt is restricted to its group and uses shared recorded payment reference', () => {
  const { store, order } = fixture([10000]);
  const group = { ...store.orderInvoices[0].snapshot, orderId: order.id };
  order.basketId = 'basket';
  store.baskets = [{ id: 'basket', receiptOrderId: 'first', orderIds: ['first', order.id], payment: { method: 'qr_manual', reference: 'BASKET', status: 'confirmed' } }];
  store.orderInvoices = [{ orderId: 'first', snapshot: { ...group, totalMinor: 999999, groups: [{ ...group, orderId: 'first', lines: [{ itemName: 'Other shop' }] }, group] } }];
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.equal(receipt.grandTotalMinor, 16000);
  assert.equal(receipt.lines.length, 1);
  assert.equal(receipt.payments[0].reference, 'BASKET');
  assert.equal(JSON.stringify(receipt).includes('Other shop'), false);
});
test('recorded payment methods are preserved without inventing wallet or cash facts', () => {
  for (const [method, type] of [['gcash', 'digital'], ['maya', 'digital'], ['bank_transfer', 'digital'], ['qr_ph', 'digital'], ['cash', 'cash'], ['legacy_unknown', 'unknown']]) {
    const { store, order } = fixture([10000]);
    Object.assign(order.payments.initial, { method, amountReceivedMinor: 20000, changeMinor: 4000 });
    const receipt = acknowledgementSnapshot(store, order, at);
    assert.equal(receipt.payments[0].method, method);
    assert.equal(receipt.payments[0].type, type);
    assert.equal(receipt.payments[0].amountReceivedMinor, type === 'cash' ? 20000 : null);
    assert.equal(receipt.payments[0].changeMinor, type === 'cash' ? 4000 : null);
  }
});
test('large discrepancies and checkout snapshot disagreement fail closed', () => {
  const { store, order } = fixture();
  order.totalMinor += 3;
  assert.throws(() => acknowledgementSnapshot(store, order, at), { code: 'acknowledgement_amount_mismatch' });
  store.orderInvoices[0].snapshot.totalMinor = order.totalMinor;
  order.totalMinor += 100;
  store.orderInvoices[0].snapshot.totalMinor = order.totalMinor;
  assert.throws(() => acknowledgementSnapshot(store, order, at), { code: 'acknowledgement_amount_mismatch' });
});
test('progressive multi-item lines use the existing allocated fee and indicative unit prices', () => {
  const { store, order } = fixture([200000, 300000]);
  Object.assign(order, { serviceFeeMinor: 165000, totalMinor: 670000 });
  order.payments.initial.amountMinor = 670000;
  Object.assign(store.orderInvoices[0].snapshot, { serviceFeeMinor: 165000, grossServiceFeeMinor: 165000, totalMinor: 670000,
    serviceFeeSchedule: { version: 2, rounding: 'half_up_once', brackets: [{ upToMinor: 200000, rateBps: 4500 }, { upToMinor: 2000000, rateBps: 2500 }, { upToMinor: null, rateBps: 1500 }] } });
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines.map(l => l.subtotalMinor), [266000, 399000]);
  assert.equal(receipt.grandTotalMinor, 670000);
  assert.equal(receipt.roundingAdjustmentMinor, 0);
});
test('legacy aggregate quotes retain quantity and total without inventing a unit rate', () => {
  const { store, order } = fixture([10000]);
  store.orderInvoices = [];
  Object.assign(order, { title: 'Quoted flyers', quantity: 3 });
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines, [{ id: 'order', description: 'Quoted flyers', quantity: 3, unitPriceMinor: null, subtotalMinor: 11000 }]);
});
const previewSpec = (quantity, selection = {}) => ({ quoteRequestId: 'qreq_1', quoteOption: 'A',
  productSelection: { productId: 'prod_1', version: 1, name: 'T-shirts', mode: 'each', quantity, choices: [], ...selection } });
test('confirmed preview product lines with quantity above 1 record null unit price without dividing or rewriting older receipts', async () => {
  // 25 shirts at PHP 6,650.00 (client subtotal) + PHP 89.00 delivery = PHP 6,739.00 total.
  const order = {
    id: 'ord_shirts', clientId: 'client', fulfillmentMode: 'delivery', state: 'out_for_delivery', riderId: 'rider',
    supplierSubtotalMinor: 500000, serviceFeeMinor: 165000, grossServiceFeeMinor: 165000,
    serviceFeeSchedule: { version: 2, rounding: 'half_up_once', brackets: [{ upToMinor: 200000, rateBps: 4500 }, { upToMinor: 2000000, rateBps: 2500 }, { upToMinor: null, rateBps: 1500 }] },
    deliveryFeeMinor: 8900, totalMinor: 673900,
    payments: { initial: { method: 'qr_manual', reference: 'QR-6739', amountMinor: 673900, status: 'confirmed' },
      final_online: { method: 'qr_manual', amountMinor: 0, status: 'not_required' } },
  };
  const snapshot = {
    ...order, itemSubtotalMinor: 500000,
    lines: [{ id: 'line_shirts', itemName: 'Custom quote: T-shirts', quantity: 25, unitPriceMinor: 500000, amountMinor: 500000 }],
  };
  const store = {
    users: [{ id: 'client', name: 'Client name' }],
    orderInvoices: [{ orderId: order.id, snapshot }],
    orderLineItems: [{ id: 'line_shirts', orderId: order.id, itemNameSnapshot: 'Custom quote: T-shirts', quantity: 25,
      effectiveUnitPriceMinor: 500000, lineSubtotalMinor: 500000, pricingUnitSnapshot: 'whole_job', structuredSpecSnapshot: previewSpec(25) }],
  };
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines, [{
    id: 'line_shirts', description: 'Custom quote: T-shirts', quantity: 25,
    unitPriceMinor: null, subtotalMinor: 665000,
  }]);
  assert.equal(receipt.deliveryFeeMinor, 8900);
  assert.equal(receipt.grandTotalMinor, 673900);
  assert.equal(receipt.roundingAdjustmentMinor, 0);
  const pdf = acknowledgementPdf({ ...receipt, arNumber: 'AR-0000000042' }).toString();
  assert.match(pdf, /Quantity: 25\s+Unit price: not recorded\s+Subtotal: PHP 6650\.00/);
  assert.match(pdf, /Grand total: PHP 6739\.00/);

  // An older order with line snapshots but no invoice follows the same rule.
  assert.deepEqual(acknowledgementSnapshot({ ...store, orderInvoices: [] }, order, at).lines, receipt.lines);

  // Quantity 1 on whole_job keeps its unit price (the single job is one unit).
  snapshot.lines[0].quantity = 1;
  store.orderLineItems[0].quantity = 1;
  const singleQty = acknowledgementSnapshot(store, order, at);
  assert.equal(singleQty.lines[0].unitPriceMinor, 665000);

  // An already-issued older receipt is returned untouched (no rewrite).
  const olderIssued = {
    version: 1, orderId: order.id, orderNumber: order.id, arNumber: 'AR-0000000009',
    issuedAt: '2026-10-01T00:00:00.000Z', issuedTo: 'Client name', currency: 'PHP',
    lines: [{ id: 'line_shirts', description: 'Custom quote: T-shirts', quantity: 25, unitPriceMinor: 665000, subtotalMinor: 665000 }],
    deliveryFeeMinor: 8900, organizationDiscountMinor: 0, voucherDiscountMinor: 0, roundingAdjustmentMinor: 0,
    grandTotalMinor: 673900, payments: [], note: ACKNOWLEDGEMENT_NOTE,
  };
  const { issueAcknowledgement } = await import('../src/acknowledgement-receipts.js');
  const fakeDb = {
    inWriteTransaction: () => true,
    query: async () => ({ rows: [{ snapshot: olderIssued }] }),
  };
  const retried = await issueAcknowledgement({ database: fakeDb, store, order, user: { id: 'rider', role: 'rider' }, now: () => at, id: p => `${p}_1`, audit: () => {} });
  assert.equal(retried.created, false);
  assert.equal(retried.receipt, olderIssued);
  assert.equal(retried.receipt.lines[0].unitPriceMinor, 665000);
});

test('every line that is not a confirmed preview product keeps its unit price above quantity 1', () => {
  const quote = previewSpec(37);
  const lineWith = structuredSpecSnapshot => ({ pricingUnitSnapshot: 'whole_job', structuredSpecSnapshot });
  const cases = {
    'ordinary quote without a selection': lineWith({ quoteRequestId: 'qreq_1', quoteOption: 'A', use: 'Shop sign' }),
    'ordinary whole_job listing': lineWith({ size: 'A4' }),
    'whole_job listing without a spec': lineWith(null),
    'selection without a quote request': lineWith({ productSelection: quote.productSelection }),
    'selection that is not an object': lineWith({ ...quote, productSelection: 'T-shirts' }),
    'selection without a product': lineWith(previewSpec(37, { productId: null })),
    'selection with an unknown mode': lineWith(previewSpec(37, { mode: 'whole' })),
    'per-unit listing': { pricingUnitSnapshot: 'per_unit', structuredSpecSnapshot: quote },
  };
  const stored = (orderId, fields) => ({ id: 'line0', orderId, itemNameSnapshot: 'Item 0', quantity: 37,
    effectiveUnitPriceMinor: 10000, lineSubtotalMinor: 10000, ...fields });
  const build = orderLineItems => {
    const { store, order } = fixture([10000]);
    store.orderInvoices[0].snapshot.lines[0].quantity = 37;
    return { order, store: { ...store, orderLineItems } };
  };
  const expected = [{ id: 'line0', description: 'Item 0', quantity: 37, unitPriceMinor: 11000, subtotalMinor: 11000 }];
  for (const [name, fields] of Object.entries(cases)) {
    const { store, order } = build([stored('order', fields)]);
    assert.deepEqual(acknowledgementSnapshot(store, order, at).lines, expected, name);
    assert.deepEqual(acknowledgementSnapshot({ ...store, orderInvoices: [] }, order, at).lines, expected, `${name}, no invoice`);
  }
  for (const [name, lines] of [['no order lines', undefined], ['no matching line', [{ ...stored('order', lineWith(quote)), id: 'other' }]],
    ['same line ID on another order', [stored('other', lineWith(quote))]]]) {
    const { store, order } = build(lines);
    assert.deepEqual(acknowledgementSnapshot(store, order, at).lines, expected, name);
  }
});

test('a basket receipt hides the unit price of its preview product line only', () => {
  const { store, order } = fixture([10000, 10000]);
  const { snapshot } = store.orderInvoices[0];
  for (const line of snapshot.lines) line.quantity = 37;
  order.basketId = 'basket';
  store.baskets = [{ id: 'basket', receiptOrderId: 'first', orderIds: ['first', order.id], payment: { method: 'qr_manual', reference: 'BASKET', status: 'confirmed' } }];
  store.orderInvoices = [{ orderId: 'first', snapshot: { ...snapshot, groups: [{ ...snapshot, orderId: order.id }] } }];
  store.orderLineItems = [{ id: 'line0', orderId: order.id, pricingUnitSnapshot: 'whole_job', structuredSpecSnapshot: previewSpec(37) },
    { id: 'line1', orderId: order.id, pricingUnitSnapshot: 'whole_job', structuredSpecSnapshot: { quoteRequestId: 'qreq_2' } }];
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines.map(line => [line.unitPriceMinor, line.subtotalMinor]), [[null, 11000], [11000, 11000]]);
  assert.equal(receipt.grandTotalMinor, 27000);
});

test('scan-and-copy delivery orders with multiple prints preserve their recorded per-print unit price', () => {
  for (const [sheets, copies] of [[1, 1], [2, 1], [1, 2], [3, 4], [12, 6], [40, 3]]) {
    const totalPrints = sheets * copies;
    const scanTotalMinor = sheets * 2000;
    const printUnitPriceMinor = 4000;
    const printTotalMinor = totalPrints * printUnitPriceMinor;
    const supplierSubtotalMinor = scanTotalMinor + printTotalMinor;
    const serviceFeeMinor = Math.round(supplierSubtotalMinor * 0.45);
    const deliveryFeeMinor = 8900;
    const totalMinor = supplierSubtotalMinor + serviceFeeMinor + deliveryFeeMinor;
    const lineId = `line_sc_${sheets}_${copies}`;
    const order = {
      id: `ord_sc_${sheets}_${copies}`,
      orderType: 'scan_copy',
      clientId: 'client',
      supplierId: 'supplier',
      fulfillmentMode: 'delivery',
      supplierSubtotalMinor,
      serviceFeeMinor,
      grossServiceFeeMinor: serviceFeeMinor,
      serviceFeeRateBps: 4500,
      deliveryFeeMinor,
      totalMinor,
      payments: {
        initial: { amountMinor: totalMinor, method: 'qr_manual', status: 'confirmed', reference: 'SC-REF-1' },
        final_online: { amountMinor: 0, method: 'qr_manual', status: 'not_required' },
      },
      createdAt: at,
    };
    const store = {
      users: [{ id: 'client', name: 'Client Name' }],
      orderLineItems: [{
        id: lineId,
        orderId: order.id,
        itemNameSnapshot: `Scan & copy (A1, ${sheets} sheets × ${copies})`,
        pricingUnitSnapshot: 'whole_job',
        quantity: 1,
        effectiveUnitPriceMinor: supplierSubtotalMinor,
        lineSubtotalMinor: supplierSubtotalMinor,
      }],
      orderInvoices: [{
        orderId: order.id,
        snapshot: {
          orderId: order.id,
          orderType: 'scan_copy',
          itemSubtotalMinor: supplierSubtotalMinor,
          serviceFeeMinor,
          grossServiceFeeMinor: serviceFeeMinor,
          serviceFeeRateBps: 4500,
          deliveryFeeMinor,
          totalMinor,
          lines: [{
            id: lineId,
            itemName: `Scan & copy (A1, ${sheets} sheets × ${copies})`,
            quantity: totalPrints,
            unitPriceMinor: printUnitPriceMinor,
            amountMinor: supplierSubtotalMinor,
            scanFeePerSheetMinor: 2000,
            scanTotalMinor,
            printTotalMinor,
          }],
        },
      }],
    };
    const snapshot = acknowledgementSnapshot(store, order, at);
    assert.equal(snapshot.lines.length, 1);
    assert.equal(snapshot.lines[0].quantity, totalPrints);
    assert.equal(snapshot.lines[0].unitPriceMinor, 5800, `sheets=${sheets} copies=${copies} must preserve per-print client unit price`);
    assert.equal(snapshot.grandTotalMinor, totalMinor);
  }
});

test('download has the disclaimer, exact money, signatures and nonzero adjustment only', () => {
  const { store, order } = fixture();
  const receipt = { ...acknowledgementSnapshot(store, order, at), arNumber: 'AR-0000000001' };
  const pdf = acknowledgementPdf(receipt, null, { handedOver: true }).toString();
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.match(pdf, /Rounding adjustment: PHP -0.01/);
  assert.match(pdf, /Grand total: PHP 160.11/);
  assert.match(pdf, /Collected by/);
  assert.match(pdf, /Received by/);
  assert.match(pdf, /does not replace an/);
  assert.match(pdf, /Official Receipt or final invoice/);
  receipt.roundingAdjustmentMinor = 0;
  assert.doesNotMatch(acknowledgementPdf(receipt).toString(), /Rounding adjustment/);
});

// Astra QA, 18 Dec: the receipt is signed on the rider's phone, but the download still
// asked for paper signatures. Paper lines belong only to a handover finished without one.
test('download asks for paper signatures only when the handover ended without a digital one', () => {
  const { store, order } = fixture();
  const receipt = { ...acknowledgementSnapshot(store, order, at), arNumber: 'AR-0000000001' };
  const signature = { fileId: 'fil_sig', signerName: 'Ana Cruz', signedAt: at };

  const signed = acknowledgementPdf(receipt, signature, { handedOver: true }).toString();
  assert.match(signed, /Received by: Ana Cruz/);
  assert.match(signed, /digital signature image is available privately/);
  assert.doesNotMatch(signed, /paper/i);

  const atDoor = acknowledgementPdf(receipt).toString();
  assert.match(atDoor, /Not signed yet\. The person receiving the order signs it on the rider\\?'s phone at the door\./);
  assert.doesNotMatch(atDoor, /paper/i);

  const olderBuild = acknowledgementPdf(receipt, null, { handedOver: true }).toString();
  assert.match(olderBuild, /Collected by \\?\(paper signature\\?\)/);
  assert.match(olderBuild, /Signatures remain on the paper copy/);
});

test('receipt PDF extracts accented Filipino names and punctuation with safe literal/control escaping', t => {
  const { store, order } = fixture();
  store.users[0].name = 'José Muñoz – María Peña';
  store.orderInvoices[0].snapshot.lines[0].itemName = 'Niño’s invitations – “résumé” (A\\B)';
  const receipt = { ...acknowledgementSnapshot(store, order, at), arNumber: 'AR-0000000001' };
  receipt.payments[0].reference = 'QR (test)\\ref\n\r\t\0';
  const pdf = acknowledgementPdf(receipt);
  const scratch = mkdtempSync(join(tmpdir(), 'gg152-pdf-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const path = join(scratch, 'receipt.pdf');
  writeFileSync(path, pdf);
  const text = execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8' });
  assert.ok(text.includes(receipt.issuedTo), text);
  assert.ok(text.includes(receipt.lines[0].description), text);
  assert.ok(text.includes('QR (test)\\ref\\u000a\\u000d\\u0009\\u0000'), text);
  assert.doesNotMatch(text, /\\u00e9|\\u00f1|\\u201[389cd]/);
  if (process.env.RECEIPT_PROOF_DIR) writeFileSync(join(process.env.RECEIPT_PROOF_DIR, 'accented-receipt.pdf'), pdf);
});

const packLine = (selection = {}, fields = {}) => ({ id: 'line0', orderId: 'order', itemNameSnapshot: 'Stickers', quantity: 4,
  effectiveUnitPriceMinor: 40000, lineSubtotalMinor: 40000, pricingUnitSnapshot: 'whole_job',
  structuredSpecSnapshot: { quoteRequestId: 'qreq_1', quoteOption: 'A', productSelection: { productId: 'prod_1', version: 1,
    name: 'Stickers', mode: 'pack', quantity: 4, packQty: 50, choices: [{ group: 'Shape', name: 'Round' }], ...selection } }, ...fields });
function packFixture(line = packLine()) {
  const { store, order } = fixture([40000]);
  Object.assign(store.orderInvoices[0].snapshot.lines[0], { itemName: 'Stickers', quantity: line.quantity });
  return { order, store: { ...store, orderLineItems: [line] } };
}

test('a confirmed preview pack line names its pack size and keeps its quantity and amounts', () => {
  const { store, order } = packFixture();
  const before = structuredClone({ store, order });
  const receipt = acknowledgementSnapshot(store, order, at);
  assert.deepEqual(receipt.lines, [{ id: 'line0', description: 'Stickers (pack of 50)', quantity: 4, unitPriceMinor: null, subtotalMinor: 44000 }]);
  assert.deepEqual({ store, order }, before);
  assert.deepEqual(acknowledgementSnapshot({ ...store, orderInvoices: [] }, order, at).lines, receipt.lines);

  // Everything but the wording matches the same job without a pack size.
  const plain = acknowledgementSnapshot({ ...store, orderLineItems: [packLine({ mode: 'each' })] }, order, at);
  assert.equal(plain.lines[0].description, 'Stickers');
  assert.deepEqual({ ...receipt, lines: [{ ...receipt.lines[0], description: 'Stickers' }] }, plain);

  // The shop and rider count the same 200 pieces from the same stored line.
  assert.equal(pickupCountItemsFor(store, order)[0].expectedQuantity, 200);
  assert.deepEqual(cargoSummaryFor(store, order).lines.map(line => [line.quantity, line.packageQty]), [[4, 50]]);

  const pdf = acknowledgementPdf({ ...receipt, arNumber: 'AR-0000000001' }).toString();
  assert.ok(pdf.includes('Stickers \\(pack of 50\\)'));
  assert.match(pdf, /Quantity: 4\s+Unit price: not recorded\s+Subtotal: PHP 440\.00/);

  const single = packFixture(packLine({ quantity: 1 }, { quantity: 1 }));
  assert.deepEqual(acknowledgementSnapshot(single.store, single.order, at).lines,
    [{ id: 'line0', description: 'Stickers (pack of 50)', quantity: 1, unitPriceMinor: 44000, subtotalMinor: 44000 }]);
});

test('a line without a trusted pack size keeps its plain name and still gets a receipt', () => {
  const spec = packLine().structuredSpecSnapshot;
  const cases = {
    'no pack size': packLine({ packQty: undefined }),
    'text pack size': packLine({ packQty: '50' }),
    'pack of one': packLine({ packQty: 1 }),
    'fractional pack size': packLine({ packQty: 2.5 }),
    'piece count too large to be exact': packLine({ packQty: Number.MAX_SAFE_INTEGER }),
    'selection count differs from the receipt': packLine({ quantity: 5 }),
    'priced each': packLine({ mode: 'each' }),
    'Ask for a price': packLine({ mode: 'ask' }),
    'no product version': packLine({ version: undefined }),
    'no selection': packLine({}, { structuredSpecSnapshot: { quoteRequestId: 'qreq_1' } }),
    'no quote request': packLine({}, { structuredSpecSnapshot: { productSelection: spec.productSelection } }),
    'no spec': packLine({}, { structuredSpecSnapshot: null }),
    'ordinary pack listing': packLine({}, { pricingUnitSnapshot: 'per_package', packageQtySnapshot: 50, structuredSpecSnapshot: {} }),
    'another order': packLine({}, { orderId: 'other' }),
  };
  for (const [name, line] of Object.entries(cases)) {
    const { store, order } = packFixture(line);
    const [printed] = acknowledgementSnapshot(store, order, at).lines;
    assert.deepEqual([printed.description, printed.quantity, printed.subtotalMinor], ['Stickers', 4, 44000], name);
  }
});

test('a receipt issued before pack sizes were named is returned and signed as stored', async () => {
  const { issueAcknowledgement, recordAcknowledgementSignature } = await import('../src/acknowledgement-receipts.js');
  const { store, order } = packFixture();
  const current = acknowledgementSnapshot(store, order, at);
  const stored = Object.freeze({ ...current, arNumber: 'AR-0000000009',
    lines: Object.freeze([Object.freeze({ ...current.lines[0], description: 'Stickers' })]) });
  const text = JSON.stringify(stored);
  const queries = [];
  const database = { inWriteTransaction: () => true, query: async sql => { queries.push(sql); return { rows: [{ snapshot: stored }] }; } };
  const user = { id: 'rider', role: 'rider' };
  const { receipt, created } = await issueAcknowledgement({ database, store, order, user, now: () => at, id: p => p, audit() {} });
  assert.equal(created, false);
  assert.equal(receipt, stored);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^SELECT/);

  Object.assign(order, { riderId: user.id, riderAssignedAt: at });
  Object.assign(store, { notifications: [], roleMemberships: [], files: [{ fileId: 'sig', ownerId: user.id,
    purpose: 'acknowledgement_signature', state: 'ready', detectedContentType: 'image/png',
    references: [{ type: 'order', id: order.id, riderId: user.id, assignedAt: assignmentTime(order) }] }] });
  recordAcknowledgementSignature({ store, order, user, receipt, at, id: p => p, audit() {},
    signature: { arNumber: 'AR-0000000009', signerName: 'Client name', fileId: 'sig' } });
  assert.equal(order.acknowledgementSignature.arNumber, 'AR-0000000009');
  assert.equal(JSON.stringify(receipt), text);
  assert.doesNotMatch(acknowledgementPdf(receipt, order.acknowledgementSignature).toString(), /pack of/);
});
