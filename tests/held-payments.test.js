import { declineExpress } from '../src/express-orders.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { assessProductionLapses } from '../src/production-penalties.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { expireIssueWindows, confirmIssueWindow, publicOrderFor, activePayoutHold } from '../src/operational-model.js';
import { completeHandover } from '../src/hub-handover.js';
import { heldPayment } from '../src/held-payments.js';
import { recordShopFailure } from '../src/shop-recovery.js';
import { publicBasket } from '../src/baskets.js';
import { requestShopFailureRefund, shouldRefundShopFailure } from '../src/shop-failure-refund.js';
import { notifyRefund } from '../src/refund-notifications.js';
import { routeRefunds } from '../src/refunds.js';

function setup() {
  const store = fixture(), order = store.orders[0];
  store.settings.issueWindowHours = 2;
  order.heldPaymentVersion = 1;
  return { store, order };
}

test('handover starts 24 hours for new orders only, releasing once without paying shop stages', () => {
  for (const legacy of [false, true]) {
    const { store, order } = setup();
    if (legacy) delete order.heldPaymentVersion;
    store.settings.heldPayments.enabled = legacy;
    const before = structuredClone(order.payoutMilestones);
    assert.equal(heldPayment(store, order)?.status, legacy ? undefined : 'held');
    completeHandover(store, order, { actor: actors.rider, at: AT, id, note: 'Handed over', fileId: null });
    const due = Date.parse(AT) + (legacy ? 2 : 24) * 3600000;
    assert.equal(Date.parse(order.issueWindowExpiresAt), due);
    assert.equal(expireIssueWindows(store, new Date(due - 1)), false);
    assert.equal(expireIssueWindows(store, new Date(due).toISOString()), true);
    assert.equal(expireIssueWindows(store, new Date(due + 1)), false);
    assert.equal(heldPayment(store, order)?.releasedBy, legacy ? undefined : 'timer');
    assert.equal(store.auditLog.filter(row => row.action === 'order.held_payment_released').length, legacy ? 0 : 1);
    assert.deepEqual(order.payoutMilestones, before);
  }
});

test('client confirmation, repeated confirmations and independent dispute hold', () => {
  const { store, order } = setup();
  completeHandover(store, order, { actor: actors.rider, at: AT, id, note: 'Handed over', fileId: null });
  const issue = { orderId: order.id, status: 'open', createdAt: AT };
  store.issues.push(issue);
  assert.equal(heldPayment(store, order).status, 'disputed');
  assert.equal(activePayoutHold(store, order), true);
  assert.throws(() => confirmIssueWindow(store, order, actors.client, AT), { code: 'issue_open' });
  assert.equal(expireIssueWindows(store, order.issueWindowExpiresAt), false);
  issue.status = 'dismissed';
  confirmIssueWindow(store, order, actors.client, AT);
  assert.equal(heldPayment(store, order).releasedBy, 'client');
  assert.equal(heldPayment(store, order).status, 'released');
  assert.throws(() => confirmIssueWindow(store, order, actors.client, AT), { code: 'issue_window_not_open' });
  assert.ok(order.payoutMilestones.every(stage => stage.status !== 'released'));
});

test('pending or counter cash is never displayed as a verified held collection', () => {
  const { store, order } = setup();
  order.payments.initial.status = 'pending_confirmation';
  assert.equal(heldPayment(store, order), null);
  Object.assign(order.payments.initial, { status: 'confirmed', confirmationSource: 'counter_cash' });
  assert.equal(heldPayment(store, order), null);
  assert.equal(shouldRefundShopFailure(store, order, 'cancelled'), false);
  delete order.payments.initial.confirmationSource;
  order.paymentMethod = 'counter_cash';
  assert.equal(heldPayment(store, order), null);
  delete order.paymentMethod;
  order.cash = {};
  assert.equal(heldPayment(store, order), null);
});

test('simulated shop failure never enters the transfer ledger', () => {
  const { store, order } = setup();
  order.reviewData = true;
  recordShopFailure(store, order, { kind: 'cancelled', reason: 'Stopped', at: AT, actorId: order.supplierId, createId: id });
  assert.equal(order.state, 'cancelled');
  assert.equal(heldPayment(store, order).simulated, true);
  assert.equal(heldPayment(store, order).status, 'refunded');
  assert.equal(store.refundRequests.length, 0);
  assert.equal(publicOrderFor(order, actors.client, store).shopFailureRefund, undefined);
});

const skip = !process.env.DATABASE_URL;
async function http(t, configure, env = {}) {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await reset();
  const { store, order } = setup();
  configure(store, order);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, env);
  // Stop the API before truncation so its background reads cannot race teardown.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });
  return { api, db };
}

test('paid and held reads, Admin list, problem report through resolution and Got it', { skip }, async t => {
  const { api, db } = await http(t, (store, order) => {
    completeHandover(store, order, { actor: actors.rider, at: new Date().toISOString(), id, note: 'Handed over', fileId: null });
  });
  const path = '/orders/order';
  for (const actor of ['client', 'supplier', 'admin', 'ops']) {
    const r = await api(actor, 'GET', path);
    assert.equal(r.body.order?.heldPayment?.status, 'held', JSON.stringify(r.body));
    assert.equal(r.body.order.heldPaymentVersion, undefined);
  }
  for (const actor of ['client', 'supplier', 'rider']) assert.equal((await api(actor, 'GET', '/ops/held-payments')).status, 403);
  assert.equal((await api('ops', 'GET', '/ops/held-payments?limit=101')).status, 400);
  assert.equal((await api('ops', 'GET', '/ops/held-payments?offset=1')).body.items.length, 0);
  assert.equal((await api('ops', 'GET', '/ops/held-payments?status=held')).body.items[0].confirmedInstallmentsMinor, 12000);
  const report = await api('client', 'POST', path + '/issues', { description: 'Wrong item' });
  assert.equal(report.status, 201, JSON.stringify(report.body));
  const { claim, issue } = report.body;
  async function assertStatus(expected) {
    for (const actor of ['client', 'supplier', 'ops', 'admin']) {
      const detail = await api(actor, 'GET', path);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.order.heldPayment.status, expected, actor + ' order detail');
      const list = await api(actor, 'GET', '/orders');
      assert.equal(list.status, 200);
      assert.equal(list.body.orders[0].heldPayment.status, expected, actor + ' order list');
    }
    const jobs = await api('supplier', 'GET', '/jobs');
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body.jobs[0].heldPayment.status, expected, 'supplier jobs');
  }
  await assertStatus('disputed');
  assert.equal((await api('ops', 'POST', '/claims/' + claim.id + '/release', { reason: 'Check hold' })).status, 200);
  await assertStatus('disputed');
  const queue = await api('ops', 'GET', '/ops/held-payments');
  assert.equal(queue.body.items[0].status, 'disputed');
  assert.equal(queue.body.items[0].disputes[0].id, issue.id);
  assert.equal(queue.body.items[0].disputes[0].description, undefined);
  assert.equal((await api('client', 'POST', path + '/confirm', {})).status, 409);
  assert.equal((await api('ops', 'POST', '/issues/' + issue.id + '/resolve', { status: 'dismissed', reason: 'Resolved' })).status, 200);
  await assertStatus('held');
  const done = await api('client', 'POST', path + '/confirm', {});
  assert.equal(done.body.order?.heldPayment?.status, 'released', JSON.stringify(done.body));
  assert.equal((await loadStore(db)).orders[0].heldPaymentRelease.by, 'client');
});

test('late refunds require a governed online payment and a staff decision', () => {
  const { store, order } = setup();
  for (const role of [null, 'supplier', 'system']) {
    assert.equal(shouldRefundShopFailure(store, order, 'late', role), false);
  }
  for (const cause of ['gridgo', 'client', 'timed_out']) {
    assert.equal(shouldRefundShopFailure(store, order, cause, 'ops_admin'), false);
  }
  assert.equal(shouldRefundShopFailure(store, order, 'late', 'super_admin'), true);
  order.cash = {};
  assert.equal(shouldRefundShopFailure(store, order, 'late', 'ops_admin'), false);
  delete order.cash;
  delete order.heldPaymentVersion;
  store.settings.heldPayments.enabled = true;
  assert.equal(shouldRefundShopFailure(store, order, 'late', 'ops_admin'), false);
});

test('only staff confirmation of shop lateness opens a full refund, once', { skip }, async t => {
  const at = '2026-10-11T03:00:00.000Z';
  const { api, db } = await http(t, (store, order) => {
    const onTime = { ...structuredClone(order), id: 'on-time', readyBy: '2026-10-12T03:00:00.000Z',
      promiseBy: '2026-10-12T04:00:00.000Z', promisedDate: '2026-10-12T04:00:00.000Z' };
    store.orders.push(onTime);
    assessProductionLapses(store, { at, createId: id });
    assert.ok(store.productionLapses.some(row => row.orderId === order.id));
    assert.equal(store.refundRequests.length, 0);
  }, domainClockEnv(at));
  const confirm = (actor, orderId = 'order') => api(actor, 'POST', '/orders/' + orderId + '/shop-recovery/start',
    { cause: 'late', reason: 'Shop confirmed it missed production' });
  assert.equal((await confirm('ops', 'on-time')).body.error, 'shop_late_not_eligible');
  for (const actor of ['client', 'supplier']) assert.equal((await confirm(actor)).status, 403);
  const clientStatus = async () => (await api('client', 'GET', '/orders/order')).body.order.heldPayment.status;
  assert.equal(await clientStatus(), 'held');
  assert.equal((await loadStore(db)).refundRequests.length, 0);

  const first = await confirm('ops');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.recovery.status, 'refund_requested');
  assert.equal(first.body.recovery.proposal, null);
  assert.equal(await clientStatus(), 'refund_pending');
  const before = await loadStore(db);
  const retry = await confirm('admin');
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body.recovery, first.body.recovery);
  const after = await loadStore(db);
  for (const key of ['refundRequests', 'refundEvents', 'supplierVerificationLedger', 'notifications']) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.equal(after.orders.find(row => row.id === 'order').shopFailureEvents.length, 1);
  assert.equal(after.refundRequests.length, 1);
  assert.equal(after.refundPayments.length, 0);
  assert.equal(after.refundEvents.length, 1);
  assert.equal(after.refundEvents[0].actorId, 'ops');
  assert.equal(after.refundEvents[0].data.shopFailure, 'late');
  const refund = after.refundRequests[0];
  assert.equal(refund.id, first.body.recovery.refundRequestId);
  const preview = body => api('ops', 'POST', '/refund-requests/' + refund.id + '/settlement-preview',
    { expectedVersion: 1, shopEntitlementMinor: 0, riderEntitlementMinor: 0, ...body });
  assert.equal((await preview({})).body.amounts.totalMinor, 12000);
  assert.equal((await preview({ principalMinor: 9000 })).body.error, 'shop_recovery_full_refund_required');
});

for (const [state, action] of [['supplier_assigned', 'decline'], ['production', 'shop-cancel']]) {
  test(`paid ${action} opens a single full refund, never an automatic transfer`, { skip }, async t => {
    const { api, db } = await http(t, (store, order) => {
      for (const [fileId, purpose, ownerId] of [['qr', 'refund_qr', 'client'], ['receipt', 'refund_receipt', 'ops']]) {
        store.files.push({ fileId, purpose, ownerId, state: 'ready', originalFilename: fileId + '.png', declaredContentType: 'image/png',
          detectedContentType: 'image/png', size: 100, objectKey: 'private/' + fileId, createdAt: AT, readyAt: AT, references: [] });
      }
      order.state = state;
      order.timeline = [{ at: AT, state, by: 'system' }];
      if (state === 'supplier_assigned') order.shopAcceptance = { status: 'pending', supplierId: order.supplierId, deadlineAt: '2030-01-01T00:00:00Z' };
    });
    const res = await api('supplier', 'POST', '/orders/order/' + action, { reason: 'Unable to print' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const s = await loadStore(db), order = s.orders[0], refund = s.refundRequests[0];
    assert.equal(refund.status, 'requested');
    const notices = s.notifications.filter(n => n.type === 'refund_requested' && n.orderId === order.id);
    assert.deepEqual(notices.filter(n => n.appRole === 'client').map(n => n.body),
      ['Your shop could not do this order. Add your QR to get ₱120.00 back.']);
    assert.ok(notices.filter(n => n.appRole !== 'client').every(n => !n.body.includes('Add your QR')));
    assert.equal(s.notifications.some(n => n.type === 'order_survey_available'), false);
    // Both installed notification handlers open this order. The QR card
    // recognizes the held snapshot, cancellation kind and exact stored reason.
    const view = (await api('client', 'GET', '/orders/order')).body.order;
    assert.equal(view.refundHold, true);
    assert.equal(view.heldPayment.status, 'refund_pending');
    assert.equal(refund.kind, 'cancellation');
    assert.equal(refund.reason, 'The shop could not fulfil this order. Return the full verified collection.');
    assert.equal(refund.destination, null);
    assert.equal(order.shopRecovery.refundRequestId, refund.id);
    requestShopFailureRefund(s, order, { id, at: AT, actor: actors.supplier });
    assert.equal(s.refundRequests.length, 1);
    assert.equal(s.refundPayments.length, 0);
    assert.equal(s.refundEvents.length, 1);
    assert.equal(s.auditLog.filter(r => r.action === 'refund.requested').length, 1);
    assert.equal((await api('admin', 'GET', '/ops/held-payments')).body.items[0].refunds[0].id, refund.id);
    const path = '/refund-requests/' + refund.id;
    const preview = body => api('ops', 'POST', path + '/settlement-preview', { expectedVersion: 1, shopEntitlementMinor: 0, riderEntitlementMinor: 0, ...body });
    assert.equal((await preview({})).body.amounts.totalMinor, 12000);
    assert.equal((await preview({ shopEntitlementMinor: 100 })).body.error, 'shop_recovery_full_refund_required');
    assert.equal((await api('client', 'POST', path + '/withdraw', { expectedVersion: 1, reason: 'Retry' })).status, 409);
    const send = async (actor, action, version, body) => {
      const result = await api(actor, action === 'destination' ? 'PATCH' : 'POST', path + '/' + action,
        { expectedVersion: version, reason: 'Verified', ...body });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.refund;
    };
    await send('client', 'destination', 1, { qrFileId: 'qr', provider: 'gcash', accountName: 'Test wallet', ownershipConfirmed: true });
    await send('ops', 'review', 2, { destinationVerified: true });
    const approved = await send('ops', 'settle', 3, { workStopped: true, shopAgreement: 'No obligation', deliveryEvidence: 'Not used',
      shopEntitlementMinor: 0, riderEntitlementMinor: 0, totalMinor: 12000 });
    assert.equal(approved.status, 'approved');
    assert.equal((await api('client', 'GET', '/orders/order')).body.order.heldPayment.status, 'refund_pending');
    const reserved = await send('ops', 'payment-attempts', 4, { destinationRevision: approved.destination.revision,
      destinationVerified: true, provider: 'gcash', sourceWallet: 'test-wallet' });
    await send('ops', 'payments', 5, { attemptId: reserved.attempt.id, amountMinor: 12000,
      receiptFileId: 'receipt', reference: 'TEST-ONLY', paidAt: new Date().toISOString() });
    assert.equal((await api('client', 'GET', '/orders/order')).body.order.heldPayment.status, 'refunded');
    const list = (await api('ops', 'GET', '/ops/held-payments?status=refunded')).body;
    assert.equal(list.items[0].refunds[0].approvedMinor, 12000);
    assert.ok(list.items[0].refunds[0].paidAt);
    assert.equal(list.items[0].refunds[0].destination, undefined);
  });
}

test('new switch never adopts a previous order and review orders stay on the review desk', { skip }, async t => {
  const { api, db } = await http(t, (store, order) => {
    store.settings.heldPayments.enabled = true;
    for (const user of store.users) if (['client', 'supplier', 'ops'].includes(user.id)) user.reviewData = true;
    order.reviewData = true;
    const old = structuredClone(order);
    old.id = 'older';
    delete old.heldPaymentVersion;
    store.orders.push(old);
  });
  assert.equal((await api('client', 'GET', '/orders/older')).body.order.heldPayment, undefined);
  assert.deepEqual((await api('admin', 'GET', '/ops/held-payments')).body.items, []);
  for (const who of ['admin', 'ops']) {
    const result = await api(who, 'GET', '/ops/held-payments?includeReviewData=1');
    assert.deepEqual(result.body.items.map(row => row.orderId), ['order']);
    assert.equal(result.body.items[0].simulated, true);
  }
  const cancel = await api('supplier', 'POST', '/orders/order/shop-cancel', { reason: 'Test order stopped' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal((await api('client', 'GET', '/orders/order')).body.order.heldPayment.status, 'refunded');
  assert.deepEqual((await loadStore(db)).refundRequests, []);
});

test('the release clock also closes if a receipt is still undergoing verification at handover', () => {
  const { store, order } = setup();
  order.payments.initial.status = 'pending_confirmation';
  completeHandover(store, order, { actor: actors.rider, at: AT, id, note: 'Delivery', fileId: null });
  confirmIssueWindow(store, order, actors.client, AT);
  assert.equal(heldPayment(store, order), null);
  order.payments.initial.status = 'confirmed';
  assert.equal(heldPayment(store, order).status, 'released');
});

test('an outstanding adjustment waits in the same refund slot, without duplicating payout or work', () => {
  const { store, order } = setup();
  order.groupOrder = { id: 'group' };
  store.refundRequests.push({ id: 'credit', orderId: order.id, kind: 'delivery_pin', status: 'approved' });
  recordShopFailure(store, order, { kind: 'cancelled', reason: 'Stopped', at: AT, actorId: order.supplierId, createId: id });
  assert.equal(store.refundRequests.length, 1);
  assert.equal(order.shopFailureRefund.waiting, true);
  assert.equal(Object.hasOwn(order.groupOrder, 'refundRequestId'), false);
  assert.equal(heldPayment(store, order).status, 'refund_pending');
  assert.equal(activePayoutHold(store, order), true);
  store.refundRequests[0].status = 'paid';
  requestShopFailureRefund(store, order, { at: AT, id, actor: actors.ops });
  assert.equal(store.refundRequests.length, 2);
  assert.equal(order.shopRecovery.refundRequestId, store.refundRequests[1].id);
  assert.equal(order.groupOrder.refundRequestId, store.refundRequests[1].id);
});

test('a paid Express refusal holds the original assignment for refund instead of rerouting', () => {
  const { store, order } = setup();
  order.state = 'supplier_assigned';
  order.timeline = [];
  order.orderType = 'express';
  order.expressOrder = { acceptFlow: 2, events: [], declines: 0 };
  order.groupOrder = { id: 'group' };
  order.shopAcceptance = { supplierId: order.supplierId, status: 'pending' };
  declineExpress(store, order, { at: AT, id, kind: 'declined', actorId: order.supplierId });
  assert.equal(order.supplierId, 'supplier');
  assert.equal(order.expressOrder.refundRequired, true);
  assert.equal(order.expressOrder.reroute, undefined);
  assert.equal(store.refundRequests[0].orderId, order.id);
  assert.equal(store.refundRequests[0].beforeProduction, true);
  assert.equal(order.groupOrder.refundRequestId, store.refundRequests[0].id);
  assert.equal(activePayoutHold(store, order), true);
});

test('a 75% installment returns every collected centavo, including independent rounding of the fee', async () => {
  const { store, order } = setup();
  Object.assign(order, { downpaymentPercent: 75, supplierSubtotalMinor: 9999, serviceFeeMinor: 4498,
    deliveryFeeMinor: 999, totalMinor: 15496 });
  order.payments.initial.amountMinor = 11622;
  Object.assign(order.payments.final_online, { amountMinor: 3874, status: 'not_submitted' });
  order.paymentAllocations = order.paymentAllocations.flatMap((row, i) => [
    { ...row, amountMinor: [7499, 3374, 749][i] },
    { ...row, paymentCode: 'final_online', amountMinor: [2500, 1124, 250][i] },
  ]);
  recordShopFailure(store, order, { kind: 'cancelled', reason: 'Stopped', at: AT, actorId: order.supplierId, createId: id });
  const preview = body => routeRefunds({ store, now: () => AT, id, audit: () => assert.fail('Preview must be read only'), user: actors.ops, req: { method: 'POST' },
    url: new URL(`http://localhost/refund-requests/${order.shopFailureRefund.requestId}/settlement-preview`),
    readBody: async () => ({ expectedVersion: 1, shopEntitlementMinor: 0, riderEntitlementMinor: 0, ...body }) });
  assert.equal((await preview({})).body.amounts.totalMinor, 11622);
  assert.equal(store.notifications.find(n => n.type === 'refund_requested' && n.appRole === 'client').body,
    'Your shop could not do this order. Add your QR to get ₱116.22 back.');
  await assert.rejects(preview({ principalMinor: 7498 }), { code: 'shop_recovery_full_refund_required' });
  order.payoutMilestones[0].status = 'released';
  await assert.rejects(preview({}), { code: 'refund_requires_super_admin' });
});

test('one failed basket group leaves the other group held on its own clock', () => {
  const { store, order } = setup();
  const other = { ...structuredClone(order), id: 'other-order', supplierId: 'replacement' };
  store.orders.push(other);
  for (const group of store.orders) group.basketId = 'basket';
  const basket = { id: 'basket', orderIds: [order.id, other.id], receiptOrderId: order.id, totalMinor: 24000,
    payment: { status: 'confirmed', method: 'qr_manual' } };
  store.baskets.push(basket);
  recordShopFailure(store, order, { kind: 'cancelled', reason: 'Stopped', at: AT, actorId: order.supplierId, createId: id });
  completeHandover(store, other, { actor: actors.rider, at: AT, id, note: 'Delivered', fileId: null });
  const statuses = () => publicBasket(store, basket, actors.client).groups.map(group => group.order.heldPayment.status);
  assert.deepEqual(statuses(), ['refund_pending', 'held']);
  confirmIssueWindow(store, other, actors.client, AT);
  assert.deepEqual(statuses(), ['refund_pending', 'released']);
  assert.deepEqual(store.refundRequests.map(row => row.orderId), [order.id]);
  assert.equal(basket.payment.status, 'confirmed');
});

test('basket list and detail show a dispute only on the reported delivery', { skip }, async t => {
  const { api } = await http(t, (store, order) => {
    order.basketId = 'basket';
    store.orders.push({ ...structuredClone(order), id: 'second', supplierId: 'replacement' });
    store.baskets.push({ id: 'basket', clientId: order.clientId, receiptOrderId: order.id, orderIds: [order.id, 'second'],
      totalMinor: 24000, fulfillmentMode: 'delivery', deadline: order.promiseBy,
      payment: { method: 'qr_manual', status: 'confirmed', amountMinor: 24000 }, createdAt: AT, updatedAt: AT });
    completeHandover(store, order, { actor: actors.rider, at: new Date().toISOString(), id, note: 'Delivered', fileId: null });
  });
  const report = await api('client', 'POST', '/orders/order/issues', { description: 'Wrong item' });
  assert.equal(report.status, 201, JSON.stringify(report.body));
  for (const actor of ['client', 'ops']) {
    for (const path of ['/baskets/basket', '/baskets']) {
      const result = await api(actor, 'GET', path);
      assert.equal(result.status, 200);
      const basket = result.body.basket ?? result.body.baskets[0];
      assert.deepEqual(basket.groups.map(group => group.order.heldPayment.status), ['disputed', 'held'], actor + ' ' + path);
    }
  }
});

test('a removed order cannot keep the disabled held-payments list visible', { skip }, async t => {
  const { api } = await http(t, (store, order) => {
    store.settings.heldPayments.enabled = false;
    order.removedAt = AT;
  });
  assert.equal((await api('admin', 'GET', '/ops/held-payments?includeReviewData=1')).status, 404);
});

test('only held shop failures ask for the remaining verified cash, never a zero-cash QR', () => {
  const { store, order } = setup();
  const request = { id: 'request', clientId: order.clientId, kind: 'cancellation' };
  const notice = () => {
    notifyRefund(store, request, order, 'requested', id, AT);
    return store.notifications.findLast(n => n.appRole === 'client').body;
  };
  const ordinary = 'A refund was requested. Work and payouts are paused.';
  assert.equal(notice(), ordinary);
  order.shopFailureRefund = { requestId: request.id };
  delete order.heldPaymentVersion;
  assert.equal(notice(), ordinary);
  order.heldPaymentVersion = 1;
  store.refundSettlements.push({ orderId: order.id, disposition: 'delivery_adjustment', totalMinor: 123 });
  assert.equal(notice(), 'Your shop could not do this order. Add your QR to get ₱118.77 back.');
  store.refundSettlements = [];
  order.payments.initial.amountMinor = 0;
  order.paymentAllocations = [];
  assert.doesNotMatch(notice(), /QR|₱/);
});
