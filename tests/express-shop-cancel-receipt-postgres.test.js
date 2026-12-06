import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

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

async function placeOrder(t, { instantMaxMinor = 30000 } = {}) {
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
  const file = { ownerId: 'client', state: 'ready', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', size: 100, createdAt: AT, references: [] };
  store.files.push({ ...file, fileId: 'sc_art', purpose: 'artwork', objectKey: 'client/sc.pdf', originalFilename: 'sc.pdf', detected: { pageCount: 12 }, artworkCheck: { status: 'passed' } });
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
async function strandedOrder(t) {
  const { db, orderId } = await placeOrder(t);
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

test('Operations confirms a receipt the shop cancelled over; the client then gets a refund of the confirmed money', { skip }, async t => {
  const { db, api, path, order, recoveryId, before } = await strandedOrder(t);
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

test('Operations rejects a receipt the shop cancelled over; the client then closes the order with nothing to refund', { skip }, async t => {
  const { db, api, path, order, recoveryId, before } = await strandedOrder(t);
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
});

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
