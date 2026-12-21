import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { shopPaidInCash } from '../src/shop-payment-method.js';
import { shopMoneyBalances, shopPaidInCashSql, syncShopMoney } from '../src/shop-money.js';
import { counterCashDueMinor } from '../src/pickup-pin.js';

// A shop cancels an accept-first Express job after a receipt under the instant limit released it,
// before Operations checked that receipt. The shop recovery hold must not strand the receipt:
// "pending payment proofs require reconciliation first" (docs/SHOP_RECOVERY_API.md).
const skip = !process.env.DATABASE_URL;
const resetTables = 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE';
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();

test.after(async () => {
  if (skip) return;
  const db = createDatabase(process.env);
  try { await resetDatabase(db, resetTables); } finally { await db.close(); }
});

/**
 * One accept-first Express order at `supplier`. With `replacementPriceMinor`, a second shop lists the same
 * item and options (Size, Colour, Sides), so a shop recovery offers it at that per-page price.
 */
async function placeOrder(t, { instantMaxMinor = 30000, replacementPriceMinor = null, held = false, cash = false } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
  const store = fixture();
  store.settings.heldPayments = { enabled: held };
  if (cash) {
    store.settings.cash = { ...store.settings.cash, enabled: true };
    store.shopMoneyEvents = [{ id: 'cash_policy', key: 'policy:supplier:1', kind: 'policy', supplierId: 'supplier', at: AT, data: { counterCashEnabled: true, version: 1 } }];
  }
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  }
  // Without these option groups a shop cannot match the order's A4 line, so no replacement is offered.
  for (const item of store.catalogItems.filter(row => replacementPriceMinor !== null || row.supplierId !== 'replacement')) {
    for (const [n, name, label] of [[0, 'Size', 'A4'], [1, 'Colour', 'Black and white'], [2, 'Sides', 'One side']]) {
      const group = `${item.id}_group_${n}`;
      store.catalogOptionGroups.push({ id: group, catalogItemId: item.id, name, kind: 'spec', required: false, selectionMode: 'single', sortOrder: n,
        version: 1, createdAt: AT, updatedAt: AT });
      store.catalogOptions.push({ id: `${group}_option`, optionGroupId: group, label, priceModifierMinor: 0, priceMultiplierBps: null, active: true,
        sortOrder: 0, createdAt: AT, updatedAt: AT });
    }
  }
  if (replacementPriceMinor !== null) {
    store.catalogItems.find(item => item.supplierId === 'replacement').basePriceMinor = replacementPriceMinor;
    store.supplierProfiles.find(row => row.userId === 'replacement').shop = { lat: 7.062, lng: 125.601, label: 'Second counter' };
  }
  store.settings.expressCheckout = { ...(store.settings.expressCheckout || {}), manualQrInstantMaxMinor: instantMaxMinor };
  const file = { ownerId: 'client', state: 'ready', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', size: 100, createdAt: AT, references: [] };
  store.files.push({ ...file, fileId: 'sc_art', purpose: 'artwork', objectKey: 'client/sc.pdf', originalFilename: 'sc.pdf', detected: { pageCount: 12 }, artworkCheck: { status: 'passed' } });
  store.files.push({ ...file, references: [], fileId: 'sc_change_proof', purpose: 'payment_proof', objectKey: 'client/sc-change.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: 'sc-change.jpg' });
  store.files.push({ ...file, references: [], fileId: 'sc_proof', purpose: 'payment_proof', objectKey: 'client/sc.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', originalFilename: 'sc.jpg' });
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => AT });
  const draft = await call('/express/drafts', { acceptFirst: true, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
    files: [{ fileId: 'sc_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const placed = await call(`/me/carts/${draft.body.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.body.confirmation });
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  await db.transaction(() => saveStore(db, store));
  return { db, orderId: placed.body.order.id };
}

const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

/** Accept, send a receipt under the instant limit, and let the shop cancel before Operations checks it. */
async function strandedOrder(t, options = {}) {
  const { db, orderId } = await placeOrder(t, options);
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${path}/express/accept`, {}), 200);
  check(await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'SC-1', proofFileId: 'sc_proof' }), 200);
  check(await api('supplier', 'POST', `${path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  const order = async () => (await loadStore(db)).orders.find(row => row.id === orderId);
  const cancelled = await order();
  assert.equal(cancelled.state, 'payment_authorized');
  assert.equal(cancelled.payments.initial.status, 'pending_confirmation');
  assert.equal(cancelled.expressOrder.paymentRelease.kind, 'receipt_under_limit');
  assert.equal(cancelled.shopRecovery.status, 'awaiting_client');
  // Before Operations decides, the client's refund still waits for that decision, and closing the order is still refused.
  assert.equal(check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId: cancelled.shopRecovery.id }), 409).error,
    'refund_collection_reconciliation_required');
  assert.equal(check(await api('ops', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'Shop cancelled' }), 409).error, 'shop_recovery_pending');
  // Nobody else gets past the recovery hold: no new receipt, no shop work.
  assert.equal(check(await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'SC-2', proofFileId: 'sc_proof' }), 409).error,
    'shop_recovery_pending');
  return { db, api, path, order, recoveryId: cancelled.shopRecovery.id, before: cancelled };
}

/** Rewrites the stored order, for a recovery status the routes can no longer reach with a waiting receipt. */
async function shape(db, orderId, change) {
  await db.transaction(async () => {
    const store = await loadStore(db);
    change(store.orders.find(row => row.id === orderId));
    await saveStore(db, store);
  });
}

for (const replacementPriceMinor of [null, 300]) {
const offer = replacementPriceMinor === null ? 'no replacement' : 'a same-price replacement';
test(`Operations confirms a receipt the shop cancelled over (${offer}); the client then gets a refund of the confirmed money`, { skip }, async t => {
  const { db, api, path, order, recoveryId, before } = await strandedOrder(t, { replacementPriceMinor });
  const confirmed = check(await api('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200).order;
  assert.equal(confirmed.payments.initial.status, 'confirmed');
  let current = await order();
  // Deciding the money reopens nothing: same state, same recovery, still no shop.
  assert.equal(current.state, before.state);
  assert.equal(current.shopRecovery.status, 'awaiting_client');
  assert.equal(current.paymentStatus, 'paid');
  const store = await loadStore(db);
  const audit = store.auditLog.filter(row => row.orderId === current.id && row.action === 'payment.initial_confirm');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, 'ops');
  assert.equal(audit[0].detail.amountMinor, before.payments.initial.amountMinor);
  // Once decided, the receipt no longer passes the hold: no second decision.
  assert.equal(check(await api('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'late' }), 409).error, 'shop_recovery_pending');

  const refund = check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 200);
  assert.equal(refund.recovery.status, 'refund_requested');
  current = await order();
  assert.ok(current.shopRecovery.refundRequestId);
  const request = (await loadStore(db)).refundRequests.find(row => row.id === current.shopRecovery.refundRequestId);
  assert.equal(request.orderId, current.id);
  assert.equal(request.kind, 'cancellation');
});

test(`Operations rejects a receipt the shop cancelled over (${offer}); the client then closes the order with nothing to refund`, { skip }, async t => {
  const { db, api, path, order, recoveryId, before } = await strandedOrder(t, { replacementPriceMinor });
  check(await api('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'No matching transfer arrived' }), 200);
  let current = await order();
  assert.equal(current.state, before.state);
  assert.equal(current.shopRecovery.status, 'awaiting_client');
  assert.equal(current.payments.initial.status, 'not_submitted');
  assert.equal(current.expressOrder.paymentRelease.receiptRejected.reason, 'No matching transfer arrived');
  const store = await loadStore(db);
  const audit = store.auditLog.filter(row => row.orderId === current.id && row.action === 'payment.initial_reject');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].reason, 'No matching transfer arrived');
  // Nothing collected: the existing no-funds path closes the order without a refund request.
  const refund = check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 200);
  assert.equal(refund.recovery.status, 'refund_requested');
  current = await order();
  assert.equal(current.state, 'cancelled');
  assert.equal((await loadStore(db)).refundRequests.filter(row => row.orderId === current.id).length, 0);
  assert.equal(current.shopMoves, undefined);
});
}

test('only Operations, and only for the receipt itself, passes the shop recovery hold', { skip }, async t => {
  const { api, path, order } = await strandedOrder(t);
  assert.equal(check(await api('client', 'POST', `${path}/payments/initial/confirm`, {}), 409).error, 'shop_recovery_pending');
  // The balance is not this receipt; its own rule is unchanged.
  assert.equal(check(await api('ops', 'POST', `${path}/payments/final_online/confirm`, {}), 409).error, 'shop_recovery_pending');
  assert.equal((await order()).payments.initial.status, 'pending_confirmation');
});

test('a regular balance receipt under a shop recovery with no refund chosen still waits for the client', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
  const store = fixture();
  const order = store.orders[0];
  order.downpaymentPercent = 75;
  order.payments = { initial: { amountMinor: 9000, method: 'qr_manual', status: 'confirmed' },
    final_online: { amountMinor: 3000, method: 'qr_manual', status: 'pending_confirmation', reference: 'BAL-1', submittedAt: AT } };
  order.paymentAllocations = [{ paymentCode: 'initial', component: 'supplier_principal', amountMinor: 7000 },
    { paymentCode: 'initial', component: 'service_fee', amountMinor: 1000 },
    { paymentCode: 'initial', component: 'delivery_pass_through', amountMinor: 1000 },
    { paymentCode: 'final_online', component: 'supplier_principal', amountMinor: 3000 }];
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `/orders/${order.id}/shop-cancel`, { reason: 'Printer broke' }), 200);
  for (const action of ['confirm', 'reject']) {
    assert.equal(check(await api('ops', 'POST', `/orders/${order.id}/payments/final_online/${action}`, { reason: 'x' }), 409).error, 'shop_recovery_pending');
  }
});

test('with a replacement offered, the client cannot move the order before Operations decides the receipt', { skip }, async t => {
  const { api, path, order, recoveryId, before } = await strandedOrder(t, { replacementPriceMinor: 300 });
  const offered = check(await api('client', 'GET', `${path}/shop-recovery`), 200).recovery;
  assert.ok(offered.replacement);
  const refused = check(await api('client', 'POST', `${path}/shop-recovery/accept`, { recoveryId }), 409);
  assert.equal(refused.error, 'refund_collection_reconciliation_required');
  let current = await order();
  assert.deepEqual([current.state, current.supplierId, current.shopRecovery.status], [before.state, 'supplier', 'awaiting_client']);
  // Decided first, the move runs as on any paid order: the new shop accepts and the order is paid for.
  check(await api('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200);
  check(await api('client', 'POST', `${path}/shop-recovery/accept`, { recoveryId }), 200);
  current = await order();
  assert.deepEqual([current.supplierId, current.shopRecovery.status], ['replacement', 'accepted']);
  check(await api('replacement', 'POST', `${path}/express/accept`, {}), 200);
  current = await order();
  assert.equal(current.state, 'payment_authorized');
  assert.equal(current.payments.initial.status, 'confirmed');
});

for (const [label, replacementPriceMinor] of [['same-price', 300], ['cheaper', 200], ['dearer', 600]]) {
  test(`after Operations rejects the receipt, a ${label} replacement is withdrawn and only the refund remains`, { skip }, async t => {
    const { db, api, path, order, recoveryId } = await strandedOrder(t, { replacementPriceMinor });
    const offered = check(await api('ops', 'GET', `${path}/shop-recovery`), 200).recovery;
    assert.ok(offered.proposal, 'the second shop is offered');
    check(await api('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'No matching transfer arrived' }), 200);
    const rejected = await order();
    const client = check(await api('client', 'GET', `${path}/shop-recovery`), 200).recovery;
    assert.deepEqual({ replacement: client.replacement, alternatives: client.alternatives, canAccept: client.canAccept,
      canPickAlternative: client.canPickAlternative, canPayDifference: client.canPayDifference, canRefund: client.canRefund },
    { replacement: null, alternatives: [], canAccept: false, canPickAlternative: false, canPayDifference: false, canRefund: true });
    const pricing = offered.proposal.pricing;
    for (const body of [{ recoveryId }, { recoveryId, optionId: offered.proposal.optionId },
      { recoveryId, acceptTopUpMinor: pricing.clientPaysMinor }]) {
      assert.equal(check(await api('client', 'POST', `${path}/shop-recovery/accept`, body), 409).error, 'shop_recovery_not_available');
    }
    // No repricing, no shop-move refund or cover on the unpaid order.
    let current = await order();
    for (const field of ['supplierId', 'state', 'totalMinor', 'supplierSubtotalMinor', 'payments', 'payoutMilestones']) {
      assert.deepEqual(current[field], rejected[field], field);
    }
    assert.equal(current.shopMoves, undefined);
    check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 200);
    current = await order();
    assert.equal(current.state, 'cancelled');
    assert.equal((await loadStore(db)).refundRequests.filter(row => row.orderId === current.id).length, 0);
  });
}

test('Operations decides the receipt only while the recovery waits on the client or Operations', { skip }, async t => {
  const { db, api, path, order, recoveryId, before } = await strandedOrder(t);
  // A PUT is not a payment decision.
  assert.equal(check(await api('ops', 'PUT', `${path}/payments/initial/confirm`, {}), 409).error, 'shop_recovery_pending');
  // After the client chose a shop to pay more for, the receipt is no longer Operations' to decide here.
  await shape(db, before.id, current => { current.shopRecovery.status = 'awaiting_payment'; });
  for (const action of ['confirm', 'reject']) {
    assert.equal(check(await api('ops', 'POST', `${path}/payments/initial/${action}`, { reason: 'x' }), 409).error, 'shop_recovery_pending');
  }
  // Operations reviewing the recovery: the refund is open to the client, so the receipt is decided first.
  await shape(db, before.id, current => { current.shopRecovery.status = 'ops_review'; });
  assert.equal(check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 409).error, 'refund_collection_reconciliation_required');
  check(await api('admin', 'POST', `${path}/payments/initial/confirm`, {}), 200);
  const current = await order();
  assert.deepEqual([current.state, current.shopRecovery.status, current.payments.initial.status], [before.state, 'ops_review', 'confirmed']);
  assert.equal(check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 200).recovery.status, 'refund_requested');
});

/** A priced change the client paid for and Operations confirmed, while the released receipt still waits. */
async function confirmedSupplement(api, db, path, orderId) {
  const lineItemId = (await loadStore(db)).orderLineItems.find(row => row.orderId === orderId).id;
  const created = check(await api('supplier', 'POST', `${path}/change-requests`, { lineItemId, reason: 'Extra finishing',
    proposedSpec: 'Staple on left', extraPrincipalMinor: 500 }), 201).changeRequest;
  const base = `${path}/change-requests/${created.id}`;
  check(await api('client', 'POST', `${base}/answer`, { expectedVersion: 1, answer: 'accept' }), 200);
  const paid = check(await api('client', 'POST', `${base}/payment`, { expectedVersion: 2, proofFileId: 'sc_change_proof', reference: 'SC-EXTRA' }), 200);
  const amountMinor = paid.changeRequest.totalMinor;
  check(await api('ops', 'POST', `${base}/payment/confirm`, { expectedVersion: 3, amountMinor, reason: 'Verified transfer' }), 200);
  return amountMinor;
}

async function supplementOrder(t, held = false) {
  const { db, orderId } = await placeOrder(t, { held });
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${path}/express/accept`, {}), 200);
  check(await api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'SC-1', proofFileId: 'sc_proof' }), 200);
  const supplementMinor = await confirmedSupplement(api, db, path, orderId);
  const order = async () => (await loadStore(db)).orders.find(row => row.id === orderId);
  assert.equal((await order()).payments.initial.status, 'pending_confirmation');
  return { db, api, path, orderId, order, supplementMinor };
}

test('a rejected receipt never closes an order with a confirmed supplement as unpaid: the supplement is refunded', { skip }, async t => {
  const { db, api, path, orderId, order, supplementMinor } = await supplementOrder(t);
  check(await api('supplier', 'POST', `${path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  const recoveryId = (await order()).shopRecovery.id;
  // The supplement is collected, but the receipt is still Operations' to decide first.
  assert.equal(check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 409).error, 'refund_collection_reconciliation_required');
  check(await api('ops', 'POST', `${path}/payments/initial/reject`, { reason: 'No matching transfer arrived' }), 200);
  check(await api('client', 'POST', `${path}/shop-recovery/refund`, { recoveryId }), 200);
  const current = await order();
  assert.notEqual(current.state, 'cancelled');
  const [request] = (await loadStore(db)).refundRequests.filter(row => row.orderId === orderId);
  assert.equal(request.id, current.shopRecovery.refundRequestId);
  assert.equal(request.kind, 'cancellation');
  const preview = check(await api('ops', 'POST', `/refund-requests/${request.id}/settlement-preview`,
    { expectedVersion: request.version, shopEntitlementMinor: 0, riderEntitlementMinor: 0 }), 200);
  assert.equal(preview.availableTotalMinor, supplementMinor);
});

for (const recovery of [false, true]) {
  test(`with a confirmed supplement refund open${recovery ? ' during a shop recovery' : ''}, Operations still decides the released receipt`, { skip }, async t => {
    const { db, api, path, orderId, order, supplementMinor } = await supplementOrder(t);
    if (recovery) check(await api('supplier', 'POST', `${path}/shop-cancel`, { reason: 'Printer broke' }), 200);
    const filed = check(await api('client', 'POST', `${path}/refund-requests`, { kind: 'cancellation', reason: 'Not needed any more' }), 201).refund;
    if (recovery) assert.equal((await order()).shopRecovery.status, 'refund_requested');
    const preview = (expectedVersion) => api('ops', 'POST', `/refund-requests/${filed.id}/settlement-preview`,
      { expectedVersion, shopEntitlementMinor: 0, riderEntitlementMinor: 0 });
    assert.equal(check(await preview(filed.version), 409).error, 'refund_collection_reconciliation_required');
    // Anything other than the released receipt still stops under the refund.
    assert.equal(check(await api('ops', 'POST', `${path}/transition`, { state: 'cancelled', reason: 'x' }), 409).error,
      recovery ? 'shop_recovery_pending' : 'refund_fulfillment_stopped');
    check(await api('ops', 'POST', `${path}/payments/initial/confirm`, {}), 200);
    const current = await order();
    assert.equal(current.payments.initial.status, 'confirmed');
    const request = (await loadStore(db)).refundRequests.find(row => row.id === filed.id);
    assert.equal(check(await preview(request.version), 200).availableTotalMinor, current.payments.initial.amountMinor + supplementMinor);
  });
}

for (const decision of ['confirm', 'reject']) {
  test(`held Express: wait for Operations to ${decision} a receipt before refunding a shop cancellation`, { skip }, async t => {
    const { db, orderId } = await placeOrder(t, { held: true });
    const api = await apiForTest(t, domainClockEnv(at(30)));
    const path = '/orders/' + orderId;
    check(await api('supplier', 'POST', path + '/express/accept', {}), 200);
    check(await api('client', 'POST', path + '/express/pay', { method: 'qr_ph', reference: 'CHECK', proofFileId: 'sc_proof' }), 200);
    check(await api('supplier', 'POST', path + '/shop-cancel', { reason: 'Cannot finish' }), 200);
    assert.equal((await loadStore(db)).refundRequests.length, 0);
    check(await api('ops', 'POST', path + '/payments/initial/' + decision, { reason: 'Receipt checked' }), 200);
    const store = await loadStore(db);
    assert.equal(store.refundRequests.length, decision === 'confirm' ? 1 : 0);
    assert.equal(store.refundPayments.length, 0);
    if (decision === 'confirm') {
      assert.equal(store.orders[0].shopRecovery.refundRequestId, store.refundRequests[0].id);
      assert.equal((await api('client', 'GET', path)).body.order.heldPayment.status, 'refund_pending');
    } else {
      assert.equal(store.orders[0].state, 'cancelled');
      assert.equal(store.notifications.some(row => row.type === 'order_payment_rejected'), false);
      assert.ok(store.notifications.some(row => row.type === 'refund_unpaid'));
    }
  });
}

test('held Express: an earlier supplement cannot displace the automatic full refund while a receipt is pending', { skip }, async t => {
  const { db, api, path, supplementMinor } = await supplementOrder(t, true);
  check(await api('supplier', 'POST', path + '/shop-cancel', { reason: 'Cannot finish' }), 200);
  const early = await api('client', 'POST', path + '/refund-requests', { kind: 'cancellation', reason: 'Cancel' });
  assert.equal(check(early, 409).error, 'refund_collection_reconciliation_required');
  check(await api('ops', 'POST', path + '/payments/initial/reject', { reason: 'No matching transfer arrived' }), 200);
  const store = await loadStore(db);
  assert.equal(store.refundRequests.length, 1);
  const [request] = store.refundRequests;
  assert.equal(store.orders[0].shopFailureRefund.requestId, request.id);
  const preview = check(await api('ops', 'POST', `/refund-requests/${request.id}/settlement-preview`,
    { expectedVersion: request.version, shopEntitlementMinor: 0, riderEntitlementMinor: 0 }), 200);
  assert.equal(preview.availableTotalMinor, supplementMinor);
});

/**
 * The client chose cash at the first shop, which cancelled before any cash was paid. The second shop takes
 * QR only. `saved` puts back the facts an older server left on the order when it moved.
 */
async function movedCashOrder(t, { saved = false, ...options } = {}) {
  const { db, orderId } = await placeOrder(t, { replacementPriceMinor: 300, held: true, cash: true, ...options });
  const path = `/orders/${orderId}`;
  const api = await apiForTest(t, domainClockEnv(at(30)));
  const order = async () => (await loadStore(db)).orders.find(row => row.id === orderId);
  check(await api('supplier', 'POST', `${path}/express/accept`, {}), 200);
  check(await api('client', 'POST', `${path}/express/pay`, { method: 'cash_at_pickup' }), 200);
  const chosen = await order();
  assert.equal(shopPaidInCash(chosen), true);
  check(await api('supplier', 'POST', `${path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  check(await api('client', 'POST', `${path}/shop-recovery/accept`, { recoveryId: (await order()).shopRecovery.id }), 200);
  const moved = await order();
  if (saved) {
    await shape(db, orderId, row => {
      Object.assign(row, { paymentMethod: chosen.paymentMethod, clientPayment: chosen.clientPayment, paymentStatus: chosen.paymentStatus });
      row.expressOrder.paymentRelease = chosen.expressOrder.paymentRelease;
      Object.assign(row.payments.initial, { method: 'cash', submittedAt: chosen.payments.initial.submittedAt });
    });
  } else {
    assert.equal(moved.supplierId, 'replacement');
    assert.deepEqual(moved.clientPayment.methods, ['in_app_qr']);
    assert.equal(moved.paymentMethod, undefined);
    assert.equal(moved.expressOrder.paymentRelease, undefined);
    assert.equal(moved.paymentStatus, 'unpaid');
  }
  check(await api('replacement', 'POST', `${path}/express/accept`, {}), 200);
  assert.equal((await order()).state, 'awaiting_initial_payment');
  return { db, api, path, order, orderId };
}
const payQr = ({ api, path }) => api('client', 'POST', `${path}/express/pay`, { method: 'qr_ph', reference: 'MOVED-1', proofFileId: 'sc_proof' });

/** Hand over without cash, then pay the second shop its share. */
async function finishAndPayShop({ db, api, path, order, orderId }) {
  await shape(db, orderId, row => { row.state = 'ready_for_dispatch'; });
  const { expressOrder } = await order();
  const code = expressOrder.pickupCode
    ?? check(await api('client', 'POST', `${path}/express/on-my-way`, {}), 200).expressOrder.pickupPin;
  check(await api('replacement', 'POST', `${path}/express/pickup`, { code }), 200);
  assert.equal(check(await api('client', 'GET', path), 200).order.heldPayment?.status, 'held');
  check(await api('client', 'POST', `${path}/confirm`, {}), 200);
  const owed = await loadStore(db);
  syncShopMoney(owed, { at: at(60), id });
  const share = owed.orders[0].supplierPlatformPayoutMinor;
  assert.ok(share > 0);
  assert.equal(shopMoneyBalances(owed, 'replacement', at(60)).owedMinor, share);
  assert.ok(!owed.shopMoneyEvents.some(row => row.kind === 'counter_cash'));
  const released = check(await api('ops', 'POST', `${path}/milestones/delivered/release`, { reference: 'SHOP-B' }), 200);
  assert.equal(released.milestone.status, 'released');
  assert.equal(released.netAmountMinor, share);
}

for (const saved of [false, true]) {
const when = saved ? 'already saved with the old cash facts' : 'moved now';
test(`cash chosen, shop replaced, then QR within the instant limit (${when}): the new shop is paid and the payment is held`, { skip }, async t => {
  const flow = await movedCashOrder(t, { saved });
  check(await payQr(flow), 200);
  const paid = await flow.order();
  assert.equal(paid.state, 'payment_authorized');
  assert.equal(paid.expressOrder.paymentRelease.kind, 'receipt_under_limit');
  assert.deepEqual(paid.clientPayment.methods, ['in_app_qr']);
  check(await flow.api('ops', 'POST', `${flow.path}/payments/initial/confirm`, {}), 200);
  await finishAndPayShop(flow);
});

test(`cash chosen, shop replaced, then QR above the instant limit (${when}): printing waits for Operations`, { skip }, async t => {
  const flow = await movedCashOrder(t, { saved, instantMaxMinor: 0 });
  check(await payQr(flow), 200);
  const waiting = await flow.order();
  assert.equal(waiting.state, 'initial_payment_review');
  assert.equal(waiting.expressOrder.paymentRelease, undefined);
  assert.notEqual((await flow.api('replacement', 'POST', `${flow.path}/transition`, { state: 'production' })).status, 200);
  check(await flow.api('ops', 'POST', `${flow.path}/payments/initial/confirm`, {}), 200);
  assert.equal((await flow.order()).state, 'payment_authorized');
  await finishAndPayShop(flow);
});
}

for (const decision of ['confirm', 'reject']) {
test(`an above-limit receipt an older server released by mistake stops printing until Operations ${decision}s it`, { skip }, async t => {
  const flow = await movedCashOrder(t, { instantMaxMinor: 0 });
  check(await payQr(flow), 200);
  await shape(flow.db, flow.orderId, row => {
    row.state = 'payment_authorized';
    row.clientPayment = { methods: ['counter_cash'], settlement: 'daily' };
    row.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(10) };
  });
  const stale = await flow.order();
  assert.equal(shopPaidInCash(stale), false);
  assert.equal(counterCashDueMinor(stale), 0);
  assert.equal(check(await flow.api('replacement', 'POST', `${flow.path}/transition`, { state: 'production' }), 409).error, 'payment_required');
  // The counter cannot turn the QR order into a cash sale.
  await shape(flow.db, flow.orderId, row => { row.state = 'ready_for_dispatch'; });
  assert.equal(check(await flow.api('replacement', 'POST', `${flow.path}/express/pickup`, { code: '123456', cashReceived: true }), 409).error, 'payment_required');
  await shape(flow.db, flow.orderId, row => { row.state = 'payment_authorized'; });
  check(await flow.api('ops', 'POST', `${flow.path}/payments/initial/${decision}`, { reason: 'Checked' }), 200);
  const decided = await flow.order();
  assert.equal(decided.expressOrder.paymentRelease, undefined);
  assert.equal(decided.state, decision === 'confirm' ? 'payment_authorized' : 'awaiting_initial_payment');
  if (decision === 'confirm') await finishAndPayShop(flow);
});
}

for (const decision of ['confirm', 'reject']) {
test(`Operations can ${decision} that receipt after the new shop cancels too, so the client is never stuck`, { skip }, async t => {
  const flow = await movedCashOrder(t);
  check(await payQr(flow), 200);
  await shape(flow.db, flow.orderId, row => {
    row.clientPayment = { methods: ['counter_cash'], settlement: 'daily' };
    row.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(10) };
  });
  check(await flow.api('replacement', 'POST', `${flow.path}/shop-cancel`, { reason: 'No paper' }), 200);
  check(await flow.api('ops', 'POST', `${flow.path}/payments/initial/${decision}`, { reason: 'Checked' }), 200);
  const order = await flow.order();
  assert.notEqual(order.state, 'awaiting_initial_payment');
  if (decision === 'confirm') assert.equal((await loadStore(flow.db)).refundRequests.length, 1);
  else assert.equal(order.state, 'cancelled');
});
}

test('a finished QR order saved with the old cash facts is payable, and the settlement check sees it exactly as the code does', { skip }, async t => {
  const flow = await movedCashOrder(t);
  check(await payQr(flow), 200);
  check(await flow.api('ops', 'POST', `${flow.path}/payments/initial/confirm`, {}), 200);
  await shape(flow.db, flow.orderId, row => { row.clientPayment = { methods: ['counter_cash'], settlement: 'daily' }; });
  const sql = async () => (await flow.db.query(`SELECT ${shopPaidInCashSql} AS cash FROM orders o WHERE o.id=$1`, [flow.orderId])).rows[0].cash;
  const base = await flow.order();
  for (const paymentMethod of [undefined, 'qr_manual', 'counter_cash']) for (const methods of [['in_app_qr'], ['counter_cash', 'voucher']])
    for (const method of [undefined, 'qr_ph', 'cash_at_pickup']) for (const status of ['not_submitted', 'confirmed'])
      for (const confirmationSource of [null, 'manual_ops', 'counter_cash']) {
        await flow.db.transaction(async () => {
          const store = await loadStore(flow.db), row = store.orders[0];
          row.paymentMethod = paymentMethod;
          row.clientPayment = { methods, settlement: 'daily' };
          row.expressOrder.paymentRelease = method && { method, kind: method, at: AT };
          Object.assign(row.payments.initial, { status, confirmationSource });
          await saveStore(flow.db, store);
        });
        const stored = await flow.order();
        assert.equal(await sql(), shopPaidInCash(stored), JSON.stringify({ paymentMethod, methods, method, status, confirmationSource }));
      }
  await shape(flow.db, flow.orderId, row => { for (const key of Object.keys(row)) delete row[key]; Object.assign(row, structuredClone(base)); });
  assert.equal(await sql(), false);
  await finishAndPayShop(flow);
});
