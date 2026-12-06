import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { acceptFirstPickupPayment } from '../src/express-accept-first.js';
import { expireExpressPayments } from '../src/express-orders.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { issueVoucher } from '../src/vouchers.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const resetTables = 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE';
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();

test.after(async () => {
  if (skip) return;
  const db = createDatabase(process.env);
  try { await resetDatabase(db, resetTables); } finally { await db.close(); }
});

/** One accept-first Express order placed and saved; `instantMaxMinor` picks the receipt mode. */
async function placeOrder(t, { fulfillmentMode, instantMaxMinor, cash = false, voucherMinor = 0, clientIsOps = false }) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  }
  store.settings.expressCheckout = { ...(store.settings.expressCheckout || {}), manualQrInstantMaxMinor: instantMaxMinor };
  if (cash) {
    // Cash at pickup offered: platform switch on and the shop takes counter cash.
    store.settings.cash = { ...(store.settings.cash || {}), enabled: true };
    store.shopMoneyEvents = [...(store.shopMoneyEvents || []), { id: 'rr_policy', key: 'rr_policy', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } }];
  }
  const file = { ownerId: 'client', state: 'ready', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', size: 100, createdAt: AT, references: [] };
  store.files.push({ ...file, fileId: 'rr_art', purpose: 'artwork', objectKey: 'client/rr.pdf', originalFilename: 'rr.pdf', detected: { pageCount: 12 }, artworkCheck: { status: 'passed' } });
  for (const name of ['rr_proof_1', 'rr_proof_2', 'rr_proof_3']) {
    store.files.push({ ...file, fileId: name, purpose: 'payment_proof', objectKey: `client/${name}.jpg`, declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: `${name}.jpg` });
  }
  // Its own references array: the files above share one, and the artwork attaches into it.
  store.files.push({ ...file, references: [], fileId: 'rr_change_proof', purpose: 'payment_proof', objectKey: 'client/rr_change_proof.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: 'rr_change_proof.jpg' });
  if (clientIsOps) store.userRoleMemberships.push({ userId: 'client', role: 'ops_admin', createdAt: AT });
  let voucherId = null;
  if (voucherMinor) {
    const campaign = { id: 'CANCELV', code: 'CANCELV', name: 'Cancel voucher', mode: 'assigned', status: 'active', valueMinor: voucherMinor,
      totalLimit: 10, perAccountLimit: 1, validityDays: 7, createdAt: AT, updatedAt: AT };
    store.voucherCampaigns.push(campaign);
    voucherId = issueVoucher(store, campaign, 'client', { id, at: AT }).voucher.id;
  }
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => AT });
  const draft = await call('/express/drafts', { acceptFirst: true, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode,
    ...(fulfillmentMode === 'delivery' ? { dropoff: { lat: 7.07, lng: 125.61, label: 'Delivery counter' } } : {}),
    files: [{ fileId: 'rr_art', copies: fulfillmentMode === 'delivery' ? 2 : 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  if (voucherId) assert.equal((await call(`/me/carts/${draft.body.cartId}/voucher`, { voucherId })).status, 200);
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  await db.transaction(() => saveStore(db, store));
  return { db, orderId: placed.body.order.id };
}

async function money(db, orderId) {
  const rows = async (sql) => (await db.query(sql, [orderId])).rows;
  return {
    payments: await rows('SELECT code, amount_minor::bigint AS amount, status FROM order_payments WHERE order_id=$1 ORDER BY code'),
    allocations: await rows('SELECT payment_code, component, amount_minor::bigint AS amount FROM order_payment_allocations WHERE order_id=$1 ORDER BY payment_code, component'),
    payouts: await rows('SELECT code, amount_minor::bigint AS amount, status FROM payout_milestones WHERE order_id=$1 ORDER BY code'),
    shopLedger: await rows('SELECT kind, owed_delta_minor::bigint AS owed, owing_delta_minor::bigint AS owing FROM shop_money_ledger WHERE order_id=$1 ORDER BY position'),
  };
}

for (const mode of ['instant', 'manual']) {
  for (const fulfillmentMode of ['pickup', 'delivery']) {
    test(`a rejected ${mode} QR receipt on an Express ${fulfillmentMode} order can be sent again and confirmed once`, { skip }, async t => {
      // Under the limit the receipt releases the shop at once; over it, GRIDGO checks first.
      const { db, orderId } = await placeOrder(t, { fulfillmentMode, instantMaxMinor: mode === 'instant' ? 30000 : 100 });
      const path = `/orders/${orderId}`;
      const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

      const early = await apiForTest(t, domainClockEnv(at(30)));
      check(await early('supplier', 'POST', `${path}/express/accept`, {}), 200);
      check(await early('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-FIRST', proofFileId: 'rr_proof_1' }), 200);
      let order = (await loadStore(db)).orders.find(row => row.id === orderId);
      const payBy = order.expressOrder.payBy;
      assert.equal(order.state, mode === 'instant' ? 'payment_authorized' : 'initial_payment_review');
      const before = await money(db, orderId);

      // Operations rejects ten minutes later, after the original five-minute Pay window.
      const rejectedAt = at(600);
      assert.ok(Date.parse(rejectedAt) > Date.parse(payBy));
      const late = await apiForTest(t, domainClockEnv(rejectedAt));
      check(await late('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'The amount on the receipt does not match' }), 200);
      let loaded = await loadStore(db);
      order = loaded.orders.find(row => row.id === orderId);
      assert.equal(order.payments.initial.status, 'not_submitted');
      assert.equal(order.payments.initial.rejectionReason, 'The amount on the receipt does not match');
      if (mode === 'instant') {
        // The shop already started: work continues, handover waits.
        assert.equal(order.state, 'payment_authorized');
        assert.equal(order.expressOrder.paymentRelease.receiptRejected.reason, 'The amount on the receipt does not match');
        assert.equal(acceptFirstPickupPayment(order, {}), null);
      } else {
        // Nothing was released, so the client gets a fresh Pay window from the rejection.
        assert.equal(order.state, 'awaiting_initial_payment');
        assert.equal(order.expressOrder.paymentRelease ?? null, null);
        assert.equal(order.expressOrder.payBy, at(600 + 300));
        assert.equal(expireExpressPayments(structuredClone(loaded), { at: at(600 + 299), id }), false);
        // The usual rule still applies: no new receipt by then and the attempt is cancelled.
        assert.equal(expireExpressPayments(structuredClone(loaded), { at: at(600 + 300), id }), true);
        // The shop holding the slot and the client both learn the new deadline (08:15 in Manila).
        const waiting = loaded.notifications.filter(row => row.userId === 'supplier' && row.orderId === orderId && row.at === rejectedAt);
        assert.deepEqual(waiting.map(row => row.title), ['Waiting for a new payment receipt']);
        assert.match(waiting[0].body, /8:15 AM/);
        const told = loaded.notifications.filter(row => row.userId === 'client' && row.orderId === orderId && row.type === 'order_payment_rejected');
        assert.equal(told.length, 1);
        assert.match(told[0].body, /8:15 AM/);
      }
      const clientView = check(await late('client', 'GET', path), 200).order;
      assert.equal(clientView.payments.initial.status, 'not_submitted');

      // The released client sends a new receipt to the same Pay route. Before the fix an instant
      // rejection stopped here with express_payment_not_due and a checked one with express_payment_expired;
      // the rejection route is unchanged for instant receipts, so orders already in this state recover.
      const resent = await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-SECOND', proofFileId: 'rr_proof_2' });
      check(resent, 200);
      loaded = await loadStore(db);
      order = loaded.orders.find(row => row.id === orderId);
      assert.equal(order.payments.initial.status, 'pending_confirmation');
      assert.equal(order.payments.initial.reference, 'RR-SECOND');
      assert.equal(order.payments.initial.proofFileId, 'rr_proof_2');
      if (mode === 'instant') {
        // The shop is not released again: handover still waits for Operations to confirm.
        assert.equal(order.state, 'payment_authorized');
        assert.equal(order.expressOrder.paymentRelease.receiptRejected.resubmittedAt, rejectedAt);
        assert.equal(acceptFirstPickupPayment(order, {}), null);
        // The shop hears about a replacement being checked, not a second "Start printing".
        const shopNotes = loaded.notifications.filter(row => row.userId === 'supplier' && row.orderId === orderId).map(row => row.title);
        assert.equal(shopNotes.filter(title => title === 'Start printing').length, 1, JSON.stringify(shopNotes));
        assert.ok(shopNotes.includes('New payment receipt'), JSON.stringify(shopNotes));
      } else {
        // Over the limit the new receipt goes back to review; the shop is not told to print.
        assert.equal(order.state, 'initial_payment_review');
        assert.equal(order.expressOrder.paymentRelease ?? null, null);
        const shopNotes = loaded.notifications.filter(row => row.userId === 'supplier' && row.orderId === orderId).map(row => row.title);
        assert.equal(shopNotes.includes('Start printing'), false, JSON.stringify(shopNotes));
      }
      // A second receipt while one is pending is refused.
      check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-THIRD', proofFileId: 'rr_proof_2' }), 409);

      // Operations sees the new receipt and is told about it.
      const opsView = check(await late('ops', 'GET', path), 200).order;
      assert.equal(opsView.payments.initial.status, 'pending_confirmation');
      assert.equal(opsView.payments.initial.reference, 'RR-SECOND');
      assert.ok(loaded.notifications.filter(row => row.userId === 'ops' && row.orderId === orderId && /payment/i.test(row.type)).length >= 2);

      check(await late('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200);
      check(await late('ops', 'POST', `${path}/payments/initial/confirm`, {}), 409);
      order = (await loadStore(db)).orders.find(row => row.id === orderId);
      assert.equal(order.payments.initial.status, 'confirmed');
      assert.equal(order.paymentStatus, 'paid');
      assert.equal(order.state, 'payment_authorized');
      assert.equal(order.expressOrder.paymentRelease?.receiptRejected, undefined);
      if (mode === 'instant') assert.equal(acceptFirstPickupPayment(order, {}), 'released');

      // One payment of the same amount; nothing in payouts or the shop ledger counted twice.
      const after = await money(db, orderId);
      assert.deepEqual(after.payments.map(({ code, amount }) => [code, amount]), before.payments.map(({ code, amount }) => [code, amount]));
      assert.equal(after.payments.find(row => row.code === 'initial').status, 'confirmed');
      assert.equal(Number(after.payments.find(row => row.code === 'initial').amount), order.totalMinor);
      assert.deepEqual(after.allocations, before.allocations);
      assert.deepEqual(after.payouts.map(({ code, amount }) => [code, amount]), before.payouts.map(({ code, amount }) => [code, amount]));
      assert.deepEqual(after.shopLedger, before.shopLedger);
    });
  }
}

for (const [fulfillmentMode, shape] of [['pickup', 'current'], ['delivery', 'current'], ['delivery', 'before this change']]) {
  test(`a checked ${fulfillmentMode} receipt (${shape} shape) stays checked when the instant limit rises before the resend`, { skip }, async t => {
    const { db, orderId } = await placeOrder(t, { fulfillmentMode, instantMaxMinor: 100 });
    const path = `/orders/${orderId}`;
    const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };
    const early = await apiForTest(t, domainClockEnv(at(30)));
    check(await early('supplier', 'POST', `${path}/express/accept`, {}), 200);
    check(await early('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-FIRST', proofFileId: 'rr_proof_1' }), 200);
    if (shape !== 'current') {
      // A receipt already under review at deploy: dev's Pay stored paymentReview and no review marker.
      const stored = await loadStore(db);
      const pending = stored.orders.find(row => row.id === orderId);
      delete pending.expressOrder.receiptReviewRequired;
      assert.equal(pending.state, 'initial_payment_review');
      assert.deepEqual(Object.keys(pending.expressOrder.paymentReview).sort(), ['dueAt', 'requestedAt']);
      await db.transaction(() => saveStore(db, stored));
    }
    const late = await apiForTest(t, domainClockEnv(at(600)));
    check(await late('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'Unreadable screenshot' }), 200);
    // Super Admin raises the instant limit above this order's total before the client resends.
    const settings = check(await late('admin', 'GET', '/settings'), 200);
    check(await late('admin', 'PATCH', '/settings', { expectedVersion: settings.version, reason: 'Raise the instant limit',
      expressCheckout: { manualQrInstantMaxMinor: 30000 } }), 200);
    check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-SECOND', proofFileId: 'rr_proof_2' }), 200);
    let loaded = await loadStore(db);
    let order = loaded.orders.find(row => row.id === orderId);
    assert.ok(order.totalMinor <= 30000);
    // The replacement is still checked by hand: no release, no start notice, handover and dispatch wait.
    assert.equal(order.state, 'initial_payment_review');
    assert.equal(order.expressOrder.paymentRelease ?? null, null);
    assert.equal(acceptFirstPickupPayment(order, {}), null);
    const shopNotes = loaded.notifications.filter(row => row.userId === 'supplier' && row.orderId === orderId).map(row => row.title);
    assert.equal(shopNotes.includes('Start printing'), false, JSON.stringify(shopNotes));
    check(await late('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200);
    order = (await loadStore(db)).orders.find(row => row.id === orderId);
    assert.equal(order.state, 'payment_authorized');
    assert.equal(order.paymentStatus, 'paid');
  });
}

test('a receipt sent after a completed order\'s receipt was rejected goes to Operations, not into the order', { skip }, async t => {
  const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 30000 });
  const path = `/orders/${orderId}`;
  const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };
  const early = await apiForTest(t, domainClockEnv(at(30)));
  check(await early('supplier', 'POST', `${path}/express/accept`, {}), 200);
  check(await early('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-FIRST', proofFileId: 'rr_proof_1' }), 200);
  // Under the limit the counter may hand over before Operations reviews; the order then completes.
  let loaded = await loadStore(db);
  let order = loaded.orders.find(row => row.id === orderId);
  Object.assign(order, { state: 'completed', updatedAt: at(400) });
  order.expressOrder.pickedUpAt = at(300);
  await db.transaction(() => saveStore(db, loaded));
  const late = await apiForTest(t, domainClockEnv(at(600)));
  check(await late('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'No such transfer' }), 200);
  const before = await money(db, orderId);
  const sent = check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-AFTER', proofFileId: 'rr_proof_2' }), 200);
  assert.equal(sent.expressOrder.payment.lateReceipt.status, 'ops_review');
  loaded = await loadStore(db);
  order = loaded.orders.find(row => row.id === orderId);
  assert.equal(order.state, 'completed');
  assert.equal(order.payments.initial.status, 'not_submitted');
  assert.deepEqual({ ...order.expressOrder.lateReceipt, at: undefined }, { at: undefined, reference: 'RR-AFTER', proofFileId: 'rr_proof_2',
    lockedAmountMinor: order.totalMinor, expectedAmountMinor: null, reason: 'order_closed', status: 'ops_review' });
  assert.ok(loaded.notifications.some(row => row.userId === 'ops' && row.type === 'express_late_payment_receipt' && row.orderId === orderId));
  // The same receipt again returns what was kept; a different one is refused while the first waits.
  const kept = order.expressOrder.lateReceipt;
  check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-AFTER', proofFileId: 'rr_proof_2' }), 200);
  const other = check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-OTHER', proofFileId: 'rr_proof_3' }), 409);
  assert.equal(other.error, 'express_late_receipt_pending');
  assert.equal(check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-AFTER', proofFileId: 'rr_proof_3' }), 409).error,
    'express_late_receipt_pending');
  assert.deepEqual((await loadStore(db)).orders.find(row => row.id === orderId).expressOrder.lateReceipt, kept);
  check(await late('ops', 'POST', `${path}/payments/initial/confirm`, {}), 409);
  assert.deepEqual(await money(db, orderId), before);
});

test('pay/start after a checked rejection returns the fresh deadline and the rejected amount is not carried over', { skip }, async t => {
  const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 100 });
  const path = `/orders/${orderId}`;
  const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };
  const early = await apiForTest(t, domainClockEnv(at(30)));
  check(await early('supplier', 'POST', `${path}/express/accept`, {}), 200);
  const first = check(await early('client', 'POST', `${path}/express/pay/start`, {}), 200).paymentStart;
  assert.equal(first.expiresAt, at(330));
  check(await early('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-FIRST', proofFileId: 'rr_proof_1',
    expectedAmountMinor: first.amountMinor + 100 }), 200);
  let order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.payments.initial.expectedAmountMinor, first.amountMinor + 100);
  const late = await apiForTest(t, domainClockEnv(at(600)));
  check(await late('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'The amount does not match' }), 200);
  // The amount lock stays; its deadline follows the reopened window.
  const again = check(await late('client', 'POST', `${path}/express/pay/start`, {}), 200).paymentStart;
  assert.deepEqual(again, { ...first, expiresAt: at(900) });
  order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.expressOrder.payBy, at(900));
  check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-SECOND', proofFileId: 'rr_proof_2',
    expectedAmountMinor: first.amountMinor }), 200);
  order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.state, 'initial_payment_review');
  assert.equal(order.payments.initial.expectedAmountMinor, undefined);
  assert.equal(order.expressOrder.paymentReview.reason, undefined);
  assert.equal(order.expressOrder.lateReceipt ?? null, null);
  check(await late('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200);
});

test('a reopened Pay window offers only QR, with the current deadline and the review flags', { skip }, async t => {
  const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 100, cash: true });
  const path = `/orders/${orderId}`;
  const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };
  const early = await apiForTest(t, domainClockEnv(at(30)));
  check(await early('supplier', 'POST', `${path}/express/accept`, {}), 200);
  let options = check(await early('client', 'GET', path), 200).order.expressOrder.payment.options;
  assert.equal(options.defaultMethod, 'cash_at_pickup');
  check(await early('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-FIRST', proofFileId: 'rr_proof_1' }), 200);
  const late = await apiForTest(t, domainClockEnv(at(600)));
  check(await late('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'Unreadable screenshot' }), 200);
  const express = check(await late('client', 'GET', path), 200).order.expressOrder;
  options = express.payment.options;
  assert.equal(express.payBy, at(900));
  assert.equal(options.payBy, express.payBy);
  assert.equal(options.defaultMethod, 'qr_ph');
  const cash = options.methods.find(row => row.method === 'cash_at_pickup');
  assert.deepEqual([cash.available, cash.reason], [false, 'receipt_review_required']);
  const qr = options.methods.find(row => row.method === 'qr_ph');
  assert.equal(qr.available, true);
  assert.equal(qr.shopStartsOnReceipt, false);
  assert.ok(qr.reviewMinutes > 0);
  // What it advertises is what Pay takes.
  assert.equal(check(await late('client', 'POST', `${path}/express/pay`, { method: 'cash_at_pickup' }), 409).error, 'express_cash_unavailable');
  check(await late('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-SECOND', proofFileId: 'rr_proof_2' }), 200);
  assert.equal((await loadStore(db)).orders.find(row => row.id === orderId).state, 'initial_payment_review');
});

// Operations cancels an Express order the client never paid, but never over a receipt still waiting.
for (const mode of ['instant', 'manual']) {
  test(`Operations cannot cancel an Express order over a pending ${mode} receipt`, { skip }, async t => {
    const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: mode === 'instant' ? 30000 : 100 });
    const path = `/orders/${orderId}`;
    const api = await apiForTest(t, domainClockEnv(at(30)));
    assert.equal((await api('supplier', 'POST', `${path}/express/accept`, {})).status, 200);
    assert.equal((await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-CANCEL', proofFileId: 'rr_proof_1' })).status, 200);
    const refused = await api('ops', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'Duplicate order' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'payment_decision_pending');
    const order = (await loadStore(db)).orders.find(row => row.id === orderId);
    assert.equal(order.state, mode === 'instant' ? 'payment_authorized' : 'initial_payment_review');
    assert.equal(order.payments.initial.status, 'pending_confirmation');
  });
}

for (const shape of ['never paid', 'receipt rejected']) {
  test(`Operations cancels an accepted Express order whose payment never came (${shape}); the shop holding the slot is told`, { skip }, async t => {
    const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 100 });
    const path = `/orders/${orderId}`;
    const api = await apiForTest(t, domainClockEnv(at(30)));
    assert.equal((await api('supplier', 'POST', `${path}/express/accept`, {})).status, 200);
    if (shape === 'receipt rejected') {
      assert.equal((await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-NONE', proofFileId: 'rr_proof_1' })).status, 200);
      assert.equal((await api('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'No matching transfer arrived' })).status, 200);
    }
    let loaded = await loadStore(db);
    let order = loaded.orders.find(row => row.id === orderId);
    assert.equal(order.state, 'awaiting_initial_payment');
    assert.equal(order.shopAcceptance.status, 'accepted');
    const before = await money(db, orderId);

    const cancelled = await api('admin', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'The client stopped answering' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    loaded = await loadStore(db);
    order = loaded.orders.find(row => row.id === orderId);
    assert.equal(order.state, 'cancelled');
    assert.equal(order.cancelledBy, 'admin');
    assert.ok(loaded.orderJobs.filter(job => job.orderId === orderId).every(job => job.state === 'cancelled'));
    // No money moves: the payment rows stand, and the shop's unreleased entitlement nets to zero as on any cancel.
    const after = await money(db, orderId);
    assert.deepEqual({ payments: after.payments, allocations: after.allocations }, { payments: before.payments, allocations: before.allocations });
    assert.equal(after.shopLedger.filter(row => row.kind === 'entitlement').reduce((sum, row) => sum + Number(row.owed), 0), 0);
    const shopNotes = loaded.notifications.filter(row => row.userId === 'supplier' && row.orderId === orderId && row.at === at(30));
    assert.ok(shopNotes.some(row => ['shop_job_cancelled', 'express_order'].includes(row.type) && /cancelled/i.test(row.title)), JSON.stringify(shopNotes));
    const told = loaded.notifications.filter(row => row.userId === 'client' && row.orderId === orderId && row.type === 'order_cancelled');
    assert.equal(told.length, 1);
    assert.match(told[0].body, /Reason: The client stopped answering$/);

    // The client cannot pay into the closed attempt, and a second cancel changes nothing.
    const pay = await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'RR-AFTER', proofFileId: 'rr_proof_2' });
    assert.ok(pay.status === 409 || (await loadStore(db)).orders.find(row => row.id === orderId).expressOrder.lateReceipt, JSON.stringify(pay.body));
    assert.equal((await api('ops', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'Again' })).body.error, 'transition_not_allowed');
    order = (await loadStore(db)).orders.find(row => row.id === orderId);
    assert.equal(order.state, 'cancelled');
    assert.notEqual(order.payments.initial.status, 'pending_confirmation');
  });
}

test('a priced change confirmed before the shop accepts blocks the unpaid cancel; the refund path applies', { skip }, async t => {
  const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 100 });
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(at(30)));
  const check = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };
  const lineItemId = (await loadStore(db)).orderLineItems.find(row => row.orderId === orderId).id;
  const proposed = check(await api('supplier', 'POST', `${path}/change-requests`, { lineItemId, proposedSpec: 'Add a cover sheet', extraPrincipalMinor: 1000, reason: 'Client asked for a cover' }), 201);
  const changePath = `${path}/change-requests/${proposed.changeRequest.id}`;
  check(await api('client', 'POST', `${changePath}/answer`, { expectedVersion: 1, answer: 'accept' }));
  const paid = check(await api('client', 'POST', `${changePath}/payment`, { expectedVersion: 2, reference: 'CHANGE-PAID', proofFileId: 'rr_change_proof' }));
  check(await api('ops', 'POST', `${changePath}/payment/confirm`, { expectedVersion: paid.changeRequest.version, amountMinor: paid.changeRequest.totalMinor, reason: 'Transfer matched' }));
  check(await api('supplier', 'POST', `${path}/express/accept`, {}));
  let order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.state, 'awaiting_initial_payment');
  assert.equal(order.payments.initial.status, 'not_submitted');
  const refused = check(await api('ops', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'The client never paid' }), 409);
  assert.equal(refused.error, 'payment_confirmed_refund_required');
  order = (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal(order.state, 'awaiting_initial_payment');
});

test('an identity that is also the client cancelling as Operations never forfeits the client voucher', { skip }, async t => {
  const { db, orderId } = await placeOrder(t, { fulfillmentMode: 'pickup', instantMaxMinor: 100, voucherMinor: 500, clientIsOps: true });
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(at(30)));
  assert.equal((await api('supplier', 'POST', `${path}/express/accept`, {})).status, 200);
  let store = await loadStore(db);
  assert.equal(store.voucherReservations.filter(row => row.status === 'reserved' && row.data?.orderIds?.includes(orderId)).length, 1);
  const cancelled = await api('client', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'Placed by mistake' }, { headers: { 'X-GRIDGO-Role': 'ops_admin' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  store = await loadStore(db);
  const order = store.orders.find(row => row.id === orderId);
  assert.equal(order.cancelledBy, 'client');
  const reservation = store.voucherReservations.find(row => row.data?.orderIds?.includes(orderId));
  assert.equal(reservation.status, 'released');
  const voucher = store.vouchers.find(row => row.id === reservation.voucherId);
  assert.notEqual(voucher.status, 'used');
  assert.equal(store.voucherLedger.some(row => row.voucherId === voucher.id && row.kind === 'client_fault'), false);
  const audit = store.auditLog.find(row => row.entityId === orderId && row.action === 'order.transition' && row.after?.state === 'cancelled');
  assert.equal(audit.actorRole, 'ops_admin');
});
