import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { cancelVerificationReservation, prepareVerificationPayout } from '../src/supplier-verification.js';
import { remainderFromExtras } from '../src/cash-order-extras.js';
import { runShopSettlement, shopMoneyBalances, shopMoneyWorkDue, shopPaidInCashSql, syncShopMoney } from '../src/shop-money.js';
import { shopMoneySettings } from '../src/shop-money-settings.js';
import { shopPaidInCash } from '../src/shop-payment-method.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const MORNING = '2030-01-07T02:00:00.000Z', RUN_AT = '2030-01-07T08:30:00.000Z', NEXT_DAY = '2030-01-08T08:30:00.000Z', NEXT_WEEK = '2030-01-14T08:30:00.000Z';
const file = (fileId, purpose, ownerId) => ({ fileId, ownerId, purpose, state: 'ready', objectKey: `private/${fileId}`, originalFilename: `${fileId}.png`,
  declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT, references: [] });
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const refused = (r, code = 'shop_paid_in_cash') => { assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.error, code); };

/** A job in production: PHP 100.00 for the shop, PHP 10.00 for GRIDGO, to be paid in cash. */
function cashJob(store, { kind = 'solo', weekly = false, minimumMinor = 100 } = {}) {
  const order = store.orders[0];
  Object.assign(order, { state: 'production', readyBy: '2030-10-10T00:00:00.000Z', promiseBy: '2030-10-10T01:00:00.000Z' });
  store.settings.shopMoney = { ...shopMoneySettings(), launchedAt: null, minimumMinor, weeklyNettingEnabled: weekly };
  store.files.push(file('shop-qr', 'supplier_payout_qr', 'supplier'), file('client-qr', 'refund_qr', 'client'),
    ...['receipt-1', 'receipt-2'].map(name => file(name, 'payout_receipt', 'ops')), ...[1, 2, 3, 4].map(n => file(`proof-${n}`, 'payment_proof', 'client')),
    file('shop-receipt', 'cash_shop_receipt', 'rider'));
  store.supplierPayoutAccounts = [{ supplierId: 'supplier', provider: 'other', accountName: 'Fixture shop', qrFileId: 'shop-qr', version: 1, updatedAt: AT }];
  if (kind === 'delivery') {
    store.settings.cash.enabled = true;
    Object.assign(order, { cash: { version: 1, limitMinor: 150000, noShowWaitSeconds: 600 }, paymentPlan: 'cash_delivery', payoutPlanVersion: 3,
      onlineDueMinor: 0, paymentStatus: 'cash_due', riderCommissionBps: 8000, shopHandoverVersion: 2 });
    Object.assign(order.payments.initial, { method: 'cash', status: 'not_submitted' });
    order.payoutMilestones = createPayoutMilestones(order, { version: 3 });
    store.orderJobs[0].riderCommissionBps = 8000;
    store.approvalCases.push({ id: 'case_rider', userId: 'rider', kind: 'rider', status: 'approved', version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
    return order;
  }
  Object.assign(order, { orderType: 'express', fulfillmentMode: 'pickup', payoutPlanVersion: 4, heldPaymentVersion: 1, deliveryFeeMinor: 0,
    totalMinor: 11000, onlineDueMinor: 11000, dropoff: null, paymentMethod: 'counter_cash', clientPayment: { methods: ['counter_cash'], settlement: 'daily' },
    shopAcceptance: { status: 'accepted', supplierId: 'supplier', assignedAt: AT, acceptedAt: AT },
    expressOrder: { version: 1, acceptFlow: 2, originalSupplierId: 'supplier', pickupCode: '123456', printSettings: [], events: [],
      paymentRelease: { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: AT } } });
  order.payments.initial = { amountMinor: 11000, method: 'cash', status: 'not_submitted' };
  order.paymentAllocations = [{ paymentCode: 'initial', component: 'supplier_principal', amountMinor: 10000 },
    { paymentCode: 'initial', component: 'service_fee', amountMinor: 1000 }];
  order.payoutMilestones = createPayoutMilestones(order, { version: 4 });
  if (kind === 'group') order.groupOrder = { id: 'group', memberCount: 3, hostName: 'Host' };
  Object.assign(store.orderJobs[0], { fulfillmentMode: 'pickup', dropoff: null, deliveryFeeMinor: 0 });
  return order;
}

async function start(t, options, configure = () => {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = fixture();
  cashJob(store, options); configure(store);
  await db.transaction(() => saveStore(db, store));
  // A server records the day's run when it starts after payout time, so the job happens in the morning.
  const api = await apiForTest(t, domainClockEnv(MORNING));
  const mutate = work => db.transaction(async () => { const s = await loadStore(db), result = work(s); await saveStore(db, s); return result; });
  const balances = async () => ok(await api('supplier', 'GET', '/me/shop-money')).balances;
  return { api, db, mutate, balances, at: when => apiForTest(t, domainClockEnv(when)) };
}

const changes = '/orders/order/change-requests';
async function propose(api, principalMinor) {
  const { changeRequest } = ok(await api('supplier', 'POST', changes, { lineItemId: 'line', reason: 'Lamination', proposedSpec: 'Laminate', extraPrincipalMinor: principalMinor }), 201);
  return `${changes}/${changeRequest.id}`;
}
/** The client accepts and sends the transfer; Operations has not looked at it yet. */
async function sendExtra(api, principalMinor, n = 1) {
  const path = await propose(api, principalMinor);
  ok(await api('client', 'POST', `${path}/answer`, { expectedVersion: 1, answer: 'accept' }));
  ok(await api('client', 'POST', `${path}/payment`, { expectedVersion: 2, proofFileId: `proof-${n}`, reference: `EXTRA-${n}` }));
  return path;
}
async function payExtra(api, principalMinor, n = 1) {
  const path = await sendExtra(api, principalMinor, n);
  const { changeRequest } = ok(await api('ops', 'GET', path));
  ok(await api('ops', 'POST', `${path}/payment/confirm`, { expectedVersion: 3, amountMinor: changeRequest.totalMinor, reason: 'Received' }));
  return path.split('/').at(-1);
}
async function handOver({ api, mutate }) {
  await mutate(s => { s.orders[0].state = 'ready_for_dispatch'; });
  ok(await api('supplier', 'POST', '/orders/order/express/pickup', { code: '123456', cashReceived: true }));
}
async function settlement(api) {
  const { run } = ok(await api('ops', 'POST', '/ops/shop-money/run', {}));
  return { run, shop: run.data.shops.find(row => row.supplierId === 'supplier') };
}
const prepareRun = (api, run) => api('ops', 'POST', `/ops/shop-money/runs/${run.id}/shops/supplier/prepare`, {});
const sent = (transfer, n = 1) => ({ amountMinor: transfer.data.netAmountMinor, fundsSentConfirmed: true, paidAt: RUN_AT, reference: `SENT-${n}`, receiptFileId: `receipt-${n}`, reason: 'Sent' });
const confirm = (api, transfer, body) => api('ops', 'POST', `/ops/shop-money/transfers/${transfer.id}/confirm`, body);
const extraPayouts = async db => (await loadStore(db)).orderChangePayouts;

for (const kind of ['solo', 'group']) {
  test(`${kind} cash pickup: the shop is paid its share of an online extra once, and never the cash base`, { skip }, async t => {
    const flow = await start(t, { kind }), { api, db, balances } = flow;
    const path = await sendExtra(api, 5000);
    assert.equal((await balances()).owedMinor, 0, 'an unchecked transfer is not owed');
    ok(await api('ops', 'POST', `${path}/payment/confirm`, { expectedVersion: 3, amountMinor: 5500, reason: 'Received' }));
    assert.equal((await balances()).owedMinor, 5000, "GRIDGO keeps its PHP 5.00 fee");
    const key = `change:order:${path.split('/').at(-1)}`;

    await handOver(flow);
    assert.deepEqual((({ owedMinor, owingMinor, netMinor }) => ({ owedMinor, owingMinor, netMinor }))(await balances()), { owedMinor: 5000, owingMinor: 1000, netMinor: 4000 });
    for (const action of ['prepare', 'release']) refused(await api('ops', 'POST', `/orders/order/milestones/delivered/${action}`, { amountMinor: 15000, reference: 'X', receiptFileId: 'receipt-1' }));
    const evening = await flow.at(RUN_AT), { run, shop } = await settlement(evening);
    assert.deepEqual(shop.items, [{ key, orderId: 'order', amountMinor: 5000, netAmountMinor: 4000 }]);
    const { transfer } = ok(await prepareRun(evening, run));
    assert.equal(ok(await prepareRun(evening, run)).transfer.id, transfer.id);
    const attemptId = transfer.data.items[0].attemptId;
    refused(await evening('ops', 'POST', '/orders/order/payout-reservations/reconcile', { payoutKey: key, attemptId, outcome: 'paid', fundsSentConfirmed: true,
      amountMinor: 4000, paidAt: RUN_AT, reference: 'OTHER', receiptFileId: 'receipt-2', reason: 'Second record' }), 'shop_money_transfer_route_required');
    refused(await confirm(evening, transfer, { ...sent(transfer), amountMinor: 14000 }), 'verification_net_payout_amount_required');

    const answers = await Promise.all([confirm(evening, transfer, sent(transfer)), confirm(evening, transfer, sent(transfer))]);
    for (const answer of answers) ok(answer);
    assert.equal(answers.filter(answer => answer.body.replayed).length, 1);
    refused(await confirm(evening, transfer, sent(transfer, 2)), 'transfer_reconciliation_required');
    const payouts = await extraPayouts(db);
    assert.deepEqual(payouts.map(p => [p.amountMinor, p.supplierId]), [[5000, 'supplier']]);
    const paid = await balances();
    assert.deepEqual([paid.owedMinor, paid.owingMinor, paid.paidMinor], [0, 0, 4000]);

    const next = await flow.at(NEXT_DAY);
    assert.deepEqual((await settlement(next)).shop.items, []);
    refused(await api('ops', 'POST', '/orders/order/milestones/delivered/release', {}));
    const store = await loadStore(db);
    assert.notEqual(store.orders[0].payoutMilestones[0].status, 'released');
    assert.ok(!store.supplierVerificationLedger.some(e => e.payoutKey.startsWith('stage:')));
    await assert.rejects(db.query(`INSERT INTO order_change_payouts SELECT 'twice',order_id,change_id,supplier_id,amount_minor,'AGAIN',receipt_file_id,released_by,created_at FROM order_change_payouts`));
  });
}

test('an extra waits for the handover and for every payout hold', { skip }, async t => {
  const flow = await start(t), { api, db, mutate, balances } = flow;
  await payExtra(api, 5000);
  const dry = async work => { const s = await loadStore(db); work(s); return runShopSettlement(s, { at: RUN_AT, id }).data.shops.find(row => row.supplierId === 'supplier'); };
  assert.deepEqual((await dry(() => {})).held.map(h => h.reason), ['delivery_required']);
  await handOver(flow);
  const refund = status => s => s.refundRequests.push({ id: 'r', orderId: 'order', kind: 'complaint', status });
  const holds = {
    claim: s => s.claims.push({ id: 'c', orderId: 'order', status: 'open' }), 'held claim': s => s.claims.push({ id: 'c', orderId: 'order', status: 'payout_held' }),
    dispute: s => s.issues.push({ id: 'i', orderId: 'order', status: 'open' }), refund: refund('requested'), 'reviewed refund': refund('reviewed'),
    'order hold': s => { s.orders[0].payoutHold = true; }, 'old-contract dispute': s => { s.orders[0].heldPaymentVersion = 0; s.issues.push({ id: 'i', orderId: 'order', status: 'open' }); },
  };
  for (const [name, hold] of Object.entries(holds)) {
    const shop = await dry(hold);
    assert.deepEqual([shop.items, shop.held.map(h => h.reason)], [[], ['payout_held']], name);
  }
  const paused = await dry(s => { s.supplierPayoutPolicies = [{ supplierId: 'supplier', pausedUntil: NEXT_DAY }]; });
  assert.deepEqual([paused.items, paused.held[0].reason], [[], 'supplier_payout_paused']);
  const review = await dry(s => { s.orders[0].reviewData = true; });
  assert.deepEqual([review.items, review.held], [[], []]);
  assert.equal((await dry(() => {})).items.length, 1);

  // The same holds apply again between the list and the transfer.
  const evening = await flow.at(RUN_AT), { run } = await settlement(evening);
  await mutate(s => s.claims.push({ id: 'claim', orderId: 'order', status: 'open', createdAt: AT, updatedAt: AT }));
  refused(await prepareRun(evening, run), 'settlement_minimum_not_met');
  assert.equal((await balances()).owedMinor, 5000, 'a hold changes when it is paid, not what is owed');
});

test('declined, unpaid, rejected and cancelled extras are never owed', { skip }, async t => {
  const flow = await start(t), { api, mutate, balances } = flow;
  const declined = await propose(api, 4000);
  ok(await api('client', 'POST', `${declined}/answer`, { expectedVersion: 1, answer: 'decline' }));
  const path = await sendExtra(api, 5000);
  ok(await api('ops', 'POST', `${path}/payment/reject`, { expectedVersion: 3, reason: 'Not received' }));
  assert.equal((await balances()).owedMinor, 0);
  ok(await api('client', 'POST', `${path}/payment`, { expectedVersion: 4, proofFileId: 'proof-2', reference: 'EXTRA-2' }));
  ok(await api('ops', 'POST', `${path}/payment/confirm`, { expectedVersion: 5, amountMinor: 5500, reason: 'Received' }));
  assert.equal((await balances()).owedMinor, 5000);
  await mutate(s => { Object.assign(s.orders[0], { state: 'cancelled', cancelledAt: MORNING, cancelledBy: 'ops', cancellationReason: 'Not collected' }); syncShopMoney(s, { at: RUN_AT, id }); });
  assert.equal((await balances()).owedMinor, 0);
  assert.equal((await settlement(await flow.at(RUN_AT))).shop.items.length, 0);
});

async function refundExtra(api, shopEntitlementMinor, totalMinor) {
  let { refund } = ok(await api('client', 'POST', '/orders/order/refund-requests', { kind: 'cancellation', reason: 'Cannot collect',
    destination: { provider: 'gcash', accountName: 'Client', qrFileId: 'client-qr', ownershipConfirmed: true } }), 201);
  ({ refund } = ok(await api('ops', 'POST', `/refund-requests/${refund.id}/review`, { expectedVersion: refund.version, destinationVerified: true, reason: 'Checked' })));
  return ok(await api('ops', 'POST', `/refund-requests/${refund.id}/settle`, { expectedVersion: refund.version, workStopped: true, shopAgreement: 'Agreed', deliveryEvidence: 'Not collected',
    shopEntitlementMinor, riderEntitlementMinor: 0, totalMinor, reason: 'Agreed with the shop' })).refund;
}
test('a full refund leaves nothing owed; a partial refund leaves the shop exactly the part kept from its extras', { skip }, async t => {
  await t.test('full', async t => {
    const flow = await start(t), { api, balances } = flow;
    await payExtra(api, 5000);
    await refundExtra(api, 0, 5500);
    assert.equal((await balances()).owedMinor, 0);
    assert.equal((await settlement(await flow.at(RUN_AT))).shop.items.length, 0);
  });
  for (const route of ['settlement run', 'by hand']) await t.test(`partial, ${route}`, async t => {
    const flow = await start(t), { api, db, balances } = flow;
    await payExtra(api, 3333, 1); await payExtra(api, 1668, 2);
    assert.equal((await balances()).owedMinor, 5001);
    const preview = await loadStore(db);
    assert.equal(preview.orderChangePayments.length, 2);
    // Of PHP 50.01 the shop keeps PHP 12.34; the client gets PHP 37.67 and its part of the fee back.
    const { calculateRefundSettlement } = await import('../src/refund-policy.js');
    const amounts = calculateRefundSettlement(preview.orders[0], { store: preview, beforeProduction: false, shopEntitlementMinor: 1234, riderEntitlementMinor: 0 });
    assert.equal(amounts.principalMinor, 3767);
    const refund = await refundExtra(api, 1234, amounts.totalMinor);
    assert.equal((await balances()).owedMinor, 1234);
    refused(await api('ops', 'POST', `/refund-requests/${refund.id}/supplier-payout-prepare`, { expectedVersion: refund.version - 1, reason: 'Pay' }), 'refund_stale');
    if (route === 'by hand') {
      const body = { expectedVersion: refund.version, reason: 'Pay the shop' }, base = `/refund-requests/${refund.id}/supplier-payout`;
      const { payout } = ok(await api('ops', 'POST', `${base}-prepare`, body));
      assert.equal(payout.netAmountMinor, 1234);
      assert.deepEqual((await settlement(await flow.at(RUN_AT))).shop.held.map(h => h.reason), ['transfer_pending']);
      ok(await api('ops', 'POST', base, { ...body, attemptId: payout.attemptId, amountMinor: 1234, payoutAccountVersion: 1, destinationVerified: true, reference: 'SENT-1', receiptFileId: 'receipt-1' }));
    } else {
      const evening = await flow.at(RUN_AT), { run, shop } = await settlement(evening);
      assert.deepEqual(shop.items.map(i => [i.key.split(':')[0], i.amountMinor]), [['settlement', 1234]]);
      const { transfer } = ok(await prepareRun(evening, run));
      ok(await confirm(evening, transfer, sent(transfer)));
    }
    assert.equal((await loadStore(db)).refundSupplierPayouts[0].status, 'released');
    const after = await balances();
    assert.deepEqual([after.owedMinor, after.paidMinor], [0, 1234]);
    assert.equal((await settlement(await flow.at(NEXT_DAY))).shop.items.length, 0);
  });
});

test('an extra already paid through an old release of the base is not paid again', { skip }, async t => {
  const flow = await start(t), { api, db, mutate, balances } = flow;
  const changeId = await payExtra(api, 5000);
  await handOver(flow);
  await mutate(s => {
    Object.assign(s.orders[0].payoutMilestones[0], { status: 'released', releasedAt: AT, releasedBy: 'ops', reference: 'OLD-1' });
    s.orderChangePayouts.push({ id: 'old', orderId: 'order', changeId, supplierId: 'supplier', amountMinor: 5000, reference: 'OLD-1', receiptFileId: 'receipt-1', releasedBy: 'ops', createdAt: AT });
    syncShopMoney(s, { at: RUN_AT, id });
  });
  assert.equal((await balances()).owedMinor, 0);
  assert.equal((await settlement(await flow.at(RUN_AT))).shop.items.length, 0);
  assert.equal(ok(await api('ops', 'POST', '/orders/order/milestones/delivered/release', { reference: 'OLD-1' })).replayed, true);
  assert.equal((await extraPayouts(db)).length, 1);
});

test('a base and extra prepared together by an older server pay the extra once, whatever happened to that transfer', { skip }, async t => {
  for (const outcome of ['not_sent', 'paid']) await t.test(outcome, async t => {
    const flow = await start(t), { api, db, mutate, balances } = flow;
    const changeId = await payExtra(api, 5000);
    await handOver(flow);
    const attemptId = await mutate(s => {
      const { paymentMethod, clientPayment, payments, expressOrder, ...rest } = s.orders[0], old = { ...rest, payments: {} }, actor = s.users.find(u => u.id === 'ops');
      const stage = prepareVerificationPayout(s, old, { key: 'stage:order:delivered', amountMinor: 10000, at: AT, id, actor });
      prepareVerificationPayout(s, old, { key: `change:order:${changeId}`, amountMinor: 5000, at: AT, id, actor, attemptId: stage.attemptId, sharedAttempt: true });
      return stage.attemptId;
    });
    const evening = await flow.at(RUN_AT);
    assert.deepEqual((await settlement(evening)).shop.held.map(h => h.reason), ['transfer_pending']);
    const base = { payoutKey: 'stage:order:delivered', attemptId, outcome, reason: 'Checked the wallet' };
    ok(await evening('ops', 'POST', '/orders/order/payout-reservations/reconcile', outcome === 'not_sent' ? { ...base, noFundsSentConfirmed: true }
      : { ...base, fundsSentConfirmed: true, amountMinor: 14000, paidAt: RUN_AT, reference: 'OLD-1', receiptFileId: 'receipt-1' }));
    const next = await flow.at(NEXT_DAY), { run, shop } = await settlement(next);
    if (outcome === 'paid') {
      assert.deepEqual([shop.items, (await balances()).owedMinor], [[], 0]);
    } else {
      assert.deepEqual(shop.items.map(i => i.key), [`change:order:${changeId}`]);
      const { transfer } = ok(await prepareRun(next, run));
      ok(await confirm(next, transfer, sent(transfer, 2)));
    }
    assert.equal((await extraPayouts(db)).length, 1);
  });
});

test('several extras and the weekly fee net to the centavo', { skip }, async t => {
  const flow = await start(t, { weekly: true }), { api, db, balances } = flow;
  for (const [n, amount] of [333, 1001, 57].entries()) await payExtra(api, amount, n + 1);
  assert.equal((await balances()).owedMinor, 1391);
  await handOver(flow);
  const next = await flow.at(NEXT_WEEK), { run, shop } = await settlement(next);
  assert.equal(shop.items.reduce((n, i) => n + i.amountMinor, 0), 1391);
  assert.deepEqual([shop.items.length, shop.offsetMinor, shop.amountMinor, shop.payGridgoMinor], [3, 1000, 391, 0]);
  const { transfer } = ok(await prepareRun(next, run));
  ok(await confirm(next, transfer, sent(transfer)));
  const after = await balances();
  assert.deepEqual([after.owedMinor, after.owingMinor, after.paidMinor], [0, 0, 391]);
  assert.deepEqual((await extraPayouts(db)).map(p => p.amountMinor).sort((a, b) => a - b), [57, 333, 1001]);
});

test('an extra smaller than the fee debt settles with no transfer, and a hold stops that too', { skip }, async t => {
  const flow = await start(t), { api, db, mutate, balances } = flow;
  await payExtra(api, 500);
  await handOver(flow);
  const evening = await flow.at(RUN_AT), { run, shop } = await settlement(evening);
  assert.deepEqual([shop.items.length, shop.amountMinor], [1, 0]);
  const { transfer } = ok(await prepareRun(evening, run)), body = { amountMinor: 0, offsetConfirmed: true, paidAt: RUN_AT, reason: 'Offset' };
  await mutate(s => s.claims.push({ id: 'claim', orderId: 'order', status: 'open', createdAt: AT, updatedAt: AT }));
  refused(await confirm(evening, transfer, body), 'payout_held');
  await mutate(s => { s.claims[0].status = 'released'; });
  ok(await confirm(evening, transfer, body));
  assert.deepEqual((await extraPayouts(db)).map(p => [p.amountMinor, p.receiptFileId]), [[500, null]]);
  const after = await balances();
  assert.deepEqual([after.owedMinor, after.owingMinor], [0, 500]);
});

test('cash delivery: an online extra is paid after the handover and the rider’s cash is untouched', { skip }, async t => {
  const flow = await start(t, { kind: 'delivery' }), { api, db, mutate, balances } = flow;
  const changeId = await payExtra(api, 5000);
  assert.equal((await balances()).owedMinor, 5000);
  const { topup } = ok(await api('rider', 'POST', '/me/rider-wallet/topups', { amountMinor: 20000, reference: 'FUND' }), 201);
  ok(await api('ops', 'POST', `/ops/cash/topups/${topup.id}/confirm`, { reason: 'Verified' }));
  await mutate(s => Object.assign(s.orders[0], { state: 'rider_assigned', riderId: 'rider', riderAssignedAt: AT }));
  ok(await api('rider', 'POST', '/dispatch/order/cash/shop-payment', { expectedVersion: 1, amountMinor: 10000, receiptFileId: 'shop-receipt' }));
  assert.equal((await loadStore(db)).orders[0].payoutMilestones[0].status, 'released');
  const early = await loadStore(db);
  assert.deepEqual(runShopSettlement(early, { at: RUN_AT, id }).data.shops.find(s => s.supplierId === 'supplier').held.map(h => h.reason), ['delivery_required']);
  await mutate(s => { s.orders[0].state = 'delivered'; });
  const evening = await flow.at(RUN_AT), { run, shop } = await settlement(evening);
  assert.deepEqual(shop.items, [{ key: `change:order:${changeId}`, orderId: 'order', amountMinor: 5000, netAmountMinor: 5000 }]);
  const { transfer } = ok(await prepareRun(evening, run));
  ok(await confirm(evening, transfer, sent(transfer)));
  const after = await balances();
  assert.deepEqual([after.owedMinor, after.paidMinor], [0, 5000]);
  assert.equal((await settlement(await flow.at(NEXT_DAY))).shop.items.length, 0);
});

test('a paid extra keeps the order with the shop that agreed to it', { skip }, async t => {
  const { api, mutate, balances } = await start(t);
  await payExtra(api, 5000);
  await mutate(s => { s.orders[0].state = 'supplier_assigned'; });
  const moved = await api('ops', 'POST', '/orders/order/transition', { state: 'supplier_assigned', supplierId: 'replacement' });
  assert.equal(moved.status, 409, JSON.stringify(moved.body));
  const balance = await balances();
  assert.equal(balance.owedMinor, 5000);
});

/** The store after one confirmed extra, without HTTP. */
function withExtra(principalMinor = 5000, supplierId = 'supplier') {
  const store = fixture(), order = cashJob(store);
  Object.assign(order, { state: 'completed' });
  store.orderChanges.push({ id: 'extra', orderId: 'order', supplierId, status: 'applied', data: {} });
  store.orderChangePayments.push({ id: 'paid', orderId: 'order', changeId: 'extra', principalMinor, feeMinor: 500, amountMinor: principalMinor + 500 });
  return { store, order };
}
test('only the exact unpaid extra passes the cash guard; the base, a changed amount and a mixed remainder do not', () => {
  const { store, order } = withExtra(), actor = actors.ops, attempt = (key, amountMinor) => prepareVerificationPayout(store, order, { key, amountMinor, at: AT, id, actor });
  const cash = { code: 'shop_paid_in_cash', status: 409 };
  for (const [key, amount] of [['stage:order:delivered', 10000], ['stage:order:delivered', 5000], ['change:order:extra', 15000], ['change:order:extra', 4999], ['change:order:other', 5000]]) {
    assert.throws(() => attempt(key, amount), cash, `${key} ${amount}`);
  }
  const extra = attempt('change:order:extra', 5000);
  assert.equal(extra.status, 'ready');
  cancelVerificationReservation(store, order, 'change:order:extra', { at: AT, id, actor, attemptId: extra.attemptId, reason: 'Not sent' });

  const remainder = { id: 'rest', settlementId: 'settled', orderId: 'order', supplierId: 'supplier', status: 'pending', amountMinor: 3000 };
  store.refundSettlements.push({ id: 'settled', orderId: 'order', sequence: 1, disposition: 'fulfilled_with_refund', principalMinor: 2000 });
  store.refundSupplierPayouts.push(remainder);
  assert.throws(() => attempt('change:order:extra', 5000), cash, 'a settlement replaces the extra');
  assert.equal(remainderFromExtras(store, order, remainder), true);
  remainder.amountMinor = 3001;
  assert.equal(remainderFromExtras(store, order, remainder), false);
  assert.throws(() => attempt('settlement:rest', 3001), cash, 'one centavo more would come from the cash base');
});

test('an extra paid before this release becomes owed at the next balance update, once', { skip }, async t => {
  const { api, db, mutate, balances } = await start(t);
  await payExtra(api, 5000);
  // The server before this release kept no entitlement on a cash order.
  await db.query('TRUNCATE shop_money_ledger');
  assert.equal((await balances()).owedMinor, 0);
  assert.equal(await shopMoneyWorkDue(db, MORNING), true);
  await mutate(s => syncShopMoney(s, { at: MORNING, id }));
  assert.equal((await balances()).owedMinor, 5000);
  assert.equal(await shopMoneyWorkDue(db, MORNING), false);
});

test('an extra that names another shop is owed to neither shop automatically', () => {
  const { store } = withExtra(5000, 'replacement');
  syncShopMoney(store, { at: RUN_AT, id });
  for (const shop of ['supplier', 'replacement']) assert.equal(shopMoneyBalances(store, shop, RUN_AT).owedMinor, 0);
  assert.ok(runShopSettlement(store, { at: RUN_AT, id }).data.shops.every(shop => shop.items.length === 0));
});

test('the database rule for a cash order matches the server rule', { skip }, async t => {
  const { db, mutate } = await start(t);
  const markers = [() => {}, o => { o.paymentMethod = 'qr_manual'; }, o => { delete o.paymentMethod; }, o => { delete o.paymentMethod; o.clientPayment = { methods: ['in_app_qr'] }; },
    o => { delete o.paymentMethod; delete o.expressOrder.paymentRelease; o.clientPayment = { methods: ['in_app_qr'] }; },
    o => { o.paymentMethod = 'qr_manual'; Object.assign(o.payments.initial, { status: 'confirmed', confirmationSource: 'counter_cash' }); },
    o => { o.paymentMethod = 'counter_cash'; Object.assign(o.payments.initial, { status: 'confirmed', confirmationSource: 'manual_ops' }); }];
  for (const mark of markers) {
    await mutate(s => mark(s.orders[0]));
    const order = (await loadStore(db)).orders[0];
    const row = (await db.query(`SELECT order_shop_paid_in_cash(o.id) AS migrated, ${shopPaidInCashSql} AS live FROM orders o WHERE o.id='order'`)).rows[0];
    assert.deepEqual(row, { migrated: shopPaidInCash(order), live: shopPaidInCash(order) }, mark.toString());
  }
});
