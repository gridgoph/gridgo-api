import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { createPayoutMilestones, expireIssueWindows, releaseMilestone } from '../src/operational-model.js';
import { onlinePaymentClock } from '../src/held-payments.js';
import { prepareVerificationPayout } from '../src/supplier-verification.js';
import { runShopSettlement, shopMoneyBalances, syncShopMoney } from '../src/shop-money.js';
import { shopMoneySettings } from '../src/shop-money-settings.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const CODE = 'shop_paid_in_cash';
const release = '/orders/order/milestones/delivered/release';
const prepare = '/orders/order/milestones/delivered/prepare';

/** A ready Express pickup: PHP 100.00 for the shop, PHP 10.00 for GRIDGO. */
function pickup(store, { cash = true, group = false } = {}) {
  const order = store.orders[0], at = new Date().toISOString();
  Object.assign(order, { orderType: 'express', fulfillmentMode: 'pickup', state: 'ready_for_dispatch', payoutPlanVersion: 4,
    heldPaymentVersion: 1, deliveryFeeMinor: 0, totalMinor: 11000, onlineDueMinor: 11000,
    shopAcceptance: { status: 'accepted', supplierId: 'supplier', assignedAt: at, acceptedAt: at },
    expressOrder: { version: 1, acceptFlow: 2, originalSupplierId: 'supplier', pickupCode: '123456', printSettings: [], events: [],
      paymentRelease: cash ? { method: 'cash_at_pickup', kind: 'cash_at_pickup', at } : { method: 'qr_ph', kind: 'receipt_under_limit', at } } });
  order.paymentMethod = cash ? 'counter_cash' : 'qr_manual';
  order.clientPayment = { methods: [cash ? 'counter_cash' : 'in_app_qr'], settlement: 'daily' };
  order.payments.initial = { amountMinor: 11000, method: cash ? 'cash' : 'qr_manual', status: cash ? 'not_submitted' : 'confirmed' };
  order.paymentAllocations = [{ paymentCode: 'initial', component: 'supplier_principal', amountMinor: 10000 },
    { paymentCode: 'initial', component: 'service_fee', amountMinor: 1000 }];
  order.payoutMilestones = createPayoutMilestones(order, { version: 4 });
  if (group) order.groupOrder = { id: 'group', memberCount: 3, hostName: 'Host' };
  order.dropoff = null;
  Object.assign(store.orderJobs[0], { fulfillmentMode: 'pickup', dropoff: null });
  store.orderJobs[0].deliveryFeeMinor = 0;
  store.settings.shopMoney = { ...shopMoneySettings(), launchedAt: null };
  return order;
}

async function http(t, configure) {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await reset();
  const store = fixture();
  configure(store);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t);
  t.after(async () => { try { await reset(); } finally { await db.close(); } });
  const mutate = work => db.transaction(async () => { const s = await loadStore(db); const result = work(s); await saveStore(db, s); return result; });
  return { api, db, mutate };
}
const refused = r => {
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.error, CODE);
  assert.match(r.body.message, /cash/);
};

for (const group of [false, true]) {
  test(`a ${group ? 'group' : 'solo'} pickup paid in cash at the shop completes and never pays the shop again`, { skip }, async t => {
    const { api, db } = await http(t, s => pickup(s, { group }));
    const handed = await api('supplier', 'POST', '/orders/order/express/pickup', { code: '123456', cashReceived: true });
    assert.equal(handed.status, 200, JSON.stringify(handed.body));
    const before = await loadStore(db);
    assert.equal(before.orders[0].payments.initial.confirmationSource, 'counter_cash');
    for (const actor of ['ops', 'admin']) for (const path of [prepare, release]) refused(await api(actor, 'POST', path, {}));
    const confirmed = await api('client', 'POST', '/orders/order/confirm', {});
    assert.equal(confirmed.body.order?.state, 'completed', JSON.stringify(confirmed.body));
    refused(await api('ops', 'POST', release, {}));
    // Closing the payout says the same thing instead of asking staff to release a share that must not be sent.
    refused(await api('ops', 'POST', '/orders/order/transition', { state: 'payout_released' }));
    assert.equal((await api('client', 'POST', release, {})).status, 403);

    const after = await loadStore(db), order = after.orders[0];
    assert.equal(order.state, 'completed');
    assert.notEqual(order.payoutMilestones[0].status, 'released');
    assert.equal(after.supplierVerificationLedger.filter(e => e.payoutKey.startsWith('stage:')).length, 0);
    assert.ok(!after.notifications.some(n => n.type === 'shop_payout_released'));
    assert.deepEqual(shopMoneyBalances(after, 'supplier', AT), shopMoneyBalances(before, 'supplier', AT));
    assert.equal(after.shopMoneyEvents.filter(e => e.key === 'counter:order').length, 1);
    const run = runShopSettlement(after, { at: '2030-01-07T08:30:00.000Z', id });
    assert.ok(!run.data.shops.some(shop => shop.items.some(item => item.key.startsWith('stage:'))));
  });
}

test('a pickup paid by QR still releases once, and a repeat returns the same answer', { skip }, async t => {
  const { api } = await http(t, s => pickup(s, { cash: false }));
  assert.equal((await api('supplier', 'POST', '/orders/order/express/pickup', { code: '123456' })).status, 200);
  const first = await api('ops', 'POST', release, { reference: 'QR-1' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.milestone.status, 'released');
  const again = await api('ops', 'POST', release, { reference: 'QR-1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
});

test('a cash order released before this rule keeps its record and its repeat answer', { skip }, async t => {
  const { api } = await http(t, s => {
    const order = pickup(s);
    Object.assign(order, { state: 'completed', paymentStatus: 'paid' });
    Object.assign(order.payments.initial, { status: 'confirmed', confirmationSource: 'counter_cash' });
    Object.assign(order.payoutMilestones[0], { status: 'released', releasedAt: AT, releasedBy: 'ops', reference: 'OLD-1' });
  });
  const again = await api('ops', 'POST', release, { reference: 'OLD-1' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  const closed = await api('ops', 'POST', '/orders/order/transition', { state: 'payout_released' });
  assert.equal(closed.body.order?.state, 'payout_released', JSON.stringify(closed.body));
});

/** Reserves the share as an older server did, before this order was known to be paid in cash. */
const reserveAsBefore = s => {
  const { paymentMethod, clientPayment, payments, expressOrder, ...rest } = s.orders[0];
  return prepareVerificationPayout(s, { ...rest, payments: {} }, { key: 'stage:order:delivered', amountMinor: 10000, at: AT, id,
    actor: s.users.find(u => u.id === 'ops') });
};
test('a transfer prepared before this rule cannot be sent, but one already sent can still be recorded or cancelled', { skip }, async t => {
  const { api, mutate, db } = await http(t, s => {
    pickup(s);
    s.files.push({ fileId: 'receipt', ownerId: 'ops', purpose: 'payout_receipt', state: 'ready', objectKey: 'private/receipt', originalFilename: 'receipt.png',
      size: 100, declaredContentType: 'image/png', detectedContentType: 'image/png', createdAt: AT, references: [] });
  });
  assert.equal((await api('supplier', 'POST', '/orders/order/express/pickup', { code: '123456', cashReceived: true })).status, 200);
  let held = await mutate(reserveAsBefore);
  refused(await api('ops', 'POST', prepare, {}));
  refused(await api('ops', 'POST', release, { attemptId: held.attemptId, amountMinor: held.netAmountMinor, reference: 'SENT-1' }));
  const reconcile = '/orders/order/payout-reservations/reconcile', base = { payoutKey: 'stage:order:delivered', reason: 'Checked the wallet' };
  assert.equal((await api('ops', 'POST', reconcile, { ...base, attemptId: held.attemptId, outcome: 'not_sent', noFundsSentConfirmed: true })).status, 200);
  refused(await api('ops', 'POST', prepare, {}));
  held = await mutate(reserveAsBefore);
  const paid = await api('ops', 'POST', reconcile, { ...base, attemptId: held.attemptId, outcome: 'paid', fundsSentConfirmed: true,
    amountMinor: held.netAmountMinor, paidAt: AT, reference: 'SENT-1', receiptFileId: 'receipt' });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal((await loadStore(db)).orders[0].payoutMilestones[0].reference, 'SENT-1');
});

test('a refund settlement cannot send the shop a remainder it already holds in cash', { skip }, async t => {
  const { api, db } = await http(t, s => {
    const order = pickup(s);
    Object.assign(order, { state: 'completed' });
    Object.assign(order.payments.initial, { status: 'confirmed', confirmationSource: 'counter_cash' });
    order.payoutMilestones[0].status = 'superseded';
    s.refundRequests.push({ id: 'refund', orderId: 'order', clientId: 'client', policyVersion: 'available_funds_v1', status: 'approved', version: 1,
      kind: 'complaint', reason: 'Fault', beforeProduction: false, late: false, filingDeadlineAt: null, orderStateAtFiling: 'completed',
      evidenceFileIds: [], destination: null, createdAt: AT, updatedAt: AT });
    s.refundSettlements.push({ id: 'settlement', requestId: 'refund', orderId: 'order', createdBy: 'ops', createdAt: AT, sequence: 1, reason: 'Fault',
      shopAgreement: 'Agreed', deliveryEvidence: 'Pickup', disposition: 'fulfilled_with_refund', shopEntitlementMinor: 8000, riderEntitlementMinor: 0,
      principalMinor: 2000, feeMinor: 0, deliveryMinor: 0, platformDeliveryMinor: 0, totalMinor: 2000, snapshot: { remainingShopMinor: 8000, releasedMinor: 0 } });
    s.refundSupplierPayouts.push({ id: 'remainder', settlementId: 'settlement', orderId: 'order', supplierId: 'supplier', amountMinor: 8000,
      status: 'pending', reference: null, receiptFileId: null, releasedAt: null, releasedBy: null, createdAt: AT });
  });
  for (const action of ['supplier-payout-prepare', 'supplier-payout']) {
    refused(await api('ops', 'POST', `/refund-requests/refund/${action}`, { expectedVersion: 1, reason: 'Pay the shop', amountMinor: 8000 }));
  }
  const store = await loadStore(db);
  assert.equal(store.refundSupplierPayouts[0].status, 'pending');
  assert.equal(store.refundRequests[0].status, 'approved');
});

test('each cash marker refuses a release by staff or the system; a launch bonus is still payable', () => {
  const at = '2026-12-17T00:00:00.000Z';
  const markers = { cash: o => { o.cash = { noShowWaitSeconds: 900 }; }, method: o => { o.paymentMethod = 'counter_cash'; },
    snapshot: o => { delete o.paymentMethod; o.clientPayment = { methods: ['counter_cash', 'voucher'] }; },
    receipt: o => { o.payments.initial.confirmationSource = 'counter_cash'; } };
  for (const [name, mark] of Object.entries(markers)) {
    const store = fixture(), order = pickup(store, { cash: false });
    order.state = 'completed';
    assert.equal(onlinePaymentClock(order), true);
    mark(order);
    assert.equal(onlinePaymentClock(order), false, name);
    for (const actor of [actors.ops, { id: 'system', role: 'system' }]) {
      assert.throws(() => releaseMilestone(order, 'delivered', actor, at, store), { code: CODE, status: 409 }, name);
    }
    assert.throws(() => prepareVerificationPayout(store, order, { key: 'stage:order:delivered', amountMinor: 10000, at, id, actor: actors.ops }), { code: CODE });
    assert.equal(prepareVerificationPayout(store, order, { key: 'bonus:order:supplier', amountMinor: 500, at, id, actor: actors.ops }).status, 'ready');
  }
  // The answer is already the same before the client collects.
  const waiting = fixture();
  assert.throws(() => releaseMilestone(pickup(waiting), 'delivered', actors.ops, at, waiting), { code: CODE });
  const store = fixture(), voucher = pickup(store, { cash: false });
  Object.assign(voucher, { state: 'completed', clientPayment: { methods: ['in_app_qr', 'voucher'] } });
  assert.equal(releaseMilestone(voucher, 'delivered', actors.ops, at, store).status, 'released');
});

test('closing the issue window never depends on releasing a cash share, even on the oldest payout plan', () => {
  const store = fixture(), order = pickup(store);
  Object.assign(order, { state: 'issue_window_open', payoutPlanVersion: 1, issueWindowExpiresAt: AT });
  order.payments.initial.status = 'confirmed';
  order.payoutMilestones = createPayoutMilestones(order, { version: 1 });
  order.payoutMilestones.at(-1).pofFileIds = ['proof'];
  assert.equal(expireIssueWindows(store, new Date(Date.parse(AT) + 1).toISOString()), true);
  assert.equal(order.state, 'completed');
  assert.ok(order.payoutMilestones.every(stage => stage.status !== 'released'));
  syncShopMoney(store, { at: AT, id });
  assert.equal(shopMoneyBalances(store, 'supplier', AT).owedMinor, 0);
});
