import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { createPayoutMilestones } from '../src/operational-model.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest } from './fixtures/reschedule-http.js';
import { checkoutFixture, liveCheckoutDeadline, AT } from './helpers/promotion-checkout.mjs';

const skip = !process.env.DATABASE_URL;
const PROOF_USED = { error: 'payment_proof_already_used', message: 'That receipt was already used on another order.' };
const REFERENCE_USED = { error: 'payment_reference_already_used', message: 'That reference was already used on another order.' };

async function setup(t, configure = () => {}) {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, voucher_campaigns, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const store = checkoutFixture();
  // No voucher: every checkout here owes a transfer.
  store.vouchers = []; store.voucherLedger = []; store.voucherCampaigns = [];
  for (const [fileId, ownerId] of [['receipt2', 'client'], ['receipt3', 'client'], ['other_receipt', 'other']]) {
    store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'receipt')), fileId, ownerId, objectKey: `private/${fileId}` });
  }
  store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'artwork')), fileId: 'other_artwork', ownerId: 'other', objectKey: 'private/other_artwork' });
  configure(store);
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t);
  const dropoff = store.orders[0].dropoff;
  const call = async (user, method, path, body, expected = 200) => {
    const response = await api(user, method, path, body);
    assert.equal(response.status, expected, `${path}: ${JSON.stringify(response.body)}`);
    return response.body;
  };
  const cart = async (shops = 1, user = 'client') => {
    const made = await call(user, 'POST', '/me/carts', { fulfillmentMode: 'delivery', defaultDropoff: dropoff }, 201);
    const path = `/me/carts/${made.cart.id}`;
    for (const item of ['item_supplier', 'item_replacement'].slice(0, shops)) {
      await call(user, 'POST', `${path}/lines`, { catalogItemId: item, quantity: 10, optionIds: [],
        artworkFileId: user === 'client' ? 'artwork' : 'other_artwork', deadline: liveCheckoutDeadline() }, 201);
    }
    return path;
  };
  const checkout = (path, reference, proofFileId, expected = 201, user = 'client') =>
    call(user, 'POST', `${path}/checkout`, { payment: { method: 'qr_manual', reference, proofFileId } }, expected);
  return { db, api, call, cart, checkout, orders: async () => (await loadStore(db)).orders };
}
const submit = (reference, proofFileId) => ({ method: 'qr_manual', reference, ...(proofFileId ? { proofFileId } : {}) });

test('a regular checkout refuses a receipt file or reference of another order and changes nothing', { skip }, async t => {
  const { call, cart, checkout, orders } = await setup(t);
  await checkout(await cart(), 'PAY-1', 'receipt');
  const next = await cart(), before = await orders();
  assert.deepEqual(await checkout(next, 'PAY-2', 'receipt', 409), PROOF_USED);
  assert.deepEqual(await checkout(next, ' pay-1 ', 'receipt2', 409), REFERENCE_USED);
  assert.deepEqual(await orders(), before);
  assert.equal((await call('client', 'GET', next)).cart.state, 'draft');
  // The same cart is still payable with its own receipt.
  await checkout(next, 'PAY-2', 'receipt2');
});

test('an exact retry of a checkout still points to the one order it made', { skip }, async t => {
  const { api, call, cart, checkout, orders } = await setup(t);
  const path = await cart(), count = (await orders()).length;
  const body = { payment: submit('RETRY-1', 'receipt') };
  const answers = await Promise.all([1, 2, 3].map(() => api('client', 'POST', `${path}/checkout`, body)));
  const placed = answers.filter(answer => answer.status === 201);
  assert.equal(placed.length, 1);
  assert.deepEqual(answers.filter(answer => answer.status !== 201).map(answer => answer.body.error), ['cart_checked_out', 'cart_checked_out']);
  assert.equal((await checkout(path, 'RETRY-1', 'receipt', 409)).error, 'cart_checked_out');
  assert.equal((await call('client', 'GET', path)).cart.checkedOutOrderId, placed[0].body.order.id);
  assert.equal((await orders()).length, count + 1);
});

test('two carts sent with one receipt at the same moment place one order', { skip }, async t => {
  const { api, cart, orders } = await setup(t);
  for (const [first, second, refusal] of [
    [submit('RACE-1', 'receipt'), submit('RACE-2', 'receipt'), PROOF_USED],
    [submit('RACE-3', 'receipt2'), submit('RACE-3', 'receipt3'), REFERENCE_USED],
  ]) {
    const paths = [await cart(), await cart()], count = (await orders()).length;
    const answers = await Promise.all([first, second].map((payment, index) => api('client', 'POST', `${paths[index]}/checkout`, { payment })));
    assert.deepEqual(answers.map(answer => answer.status).sort(), [201, 409], JSON.stringify(answers.map(answer => answer.body.error)));
    assert.deepEqual(answers.find(answer => answer.status === 409).body, refusal);
    assert.equal((await orders()).length, count + 1);
  }
});

test('one receipt pays a basket of two shops and can be sent again after a rejection, but not for another basket', { skip }, async t => {
  const { call, cart, checkout, orders } = await setup(t);
  const { basket } = await checkout(await cart(2), 'BASKET-1', 'receipt');
  const ids = basket.groups.map(group => group.orderId);
  assert.equal(ids.length, 2);
  const paid = async () => (await orders()).filter(order => ids.includes(order.id)).map(order => order.payments.initial);
  assert.deepEqual((await paid()).map(payment => [payment.proofFileId, payment.reference]), [['receipt', 'BASKET-1'], ['receipt', 'BASKET-1']]);

  const other = await cart(2);
  assert.deepEqual(await checkout(other, 'BASKET-2', 'receipt', 409), PROOF_USED);
  assert.deepEqual(await checkout(other, 'BASKET-1', 'receipt2', 409), REFERENCE_USED);
  const second = (await checkout(other, 'BASKET-2', 'receipt2')).basket;

  await call('ops', 'POST', `/baskets/${basket.id}/payment/reject`, { reason: 'Send a clearer picture' });
  assert.deepEqual(await call('client', 'POST', `/baskets/${basket.id}/payment/submit`, submit('BASKET-1', 'receipt2'), 409), PROOF_USED);
  assert.deepEqual(await call('client', 'POST', `/baskets/${basket.id}/payment/submit`, submit('BASKET-2', 'receipt'), 409), REFERENCE_USED);
  await call('client', 'POST', `/baskets/${basket.id}/payment/submit`, submit('BASKET-1', 'receipt'));
  await call('ops', 'POST', `/baskets/${basket.id}/payment/confirm`, {});
  await call('ops', 'POST', `/baskets/${second.id}/payment/confirm`, {});
  assert.deepEqual((await paid()).map(payment => payment.status), ['confirmed', 'confirmed']);
});

test('installments each take their own receipt, and a rejected one can be sent again on its order', { skip }, async t => {
  const { call, cart, checkout } = await setup(t, store => { store.settings.downpaymentPercent = 75; });
  const first = (await checkout(await cart(), 'HALF-1', 'receipt')).order.id;
  const second = (await checkout(await cart(), 'HALF-2', 'receipt2')).order.id;
  const pay = (id, step, body, expected) => call('client', 'POST', `/orders/${id}/payments/${step}/submit`, body, expected);

  await call('ops', 'POST', `/orders/${first}/payments/initial/reject`, { reason: 'Send a clearer picture' });
  assert.deepEqual(await pay(first, 'initial', submit('HALF-1', 'receipt2'), 409), PROOF_USED);
  assert.deepEqual(await pay(first, 'downpayment', submit('half-2', 'receipt'), 409), REFERENCE_USED);
  // The same picture and reference on the same order, as Express allows.
  await pay(first, 'initial', submit('HALF-1', 'receipt'));
  assert.equal((await pay(first, 'initial', submit('HALF-1', 'receipt'), 409)).error, 'payment_already_submitted');
  await call('ops', 'POST', `/orders/${first}/payments/initial/confirm`, {});

  assert.deepEqual(await pay(first, 'final_online', submit('HALF-3', 'receipt2'), 409), PROOF_USED);
  // A receipt file is optional on this route; its reference is still compared.
  assert.deepEqual(await pay(first, 'balance', submit('HALF-2'), 409), REFERENCE_USED);
  const { order } = await pay(first, 'balance', submit('HALF-3', 'receipt3'));
  assert.equal(order.payments.final_online.status, 'pending_confirmation');
  await call('ops', 'POST', `/orders/${first}/payments/final_online/confirm`, {});

  // The balance receipt now belongs to the first order.
  await call('ops', 'POST', `/orders/${second}/payments/initial/reject`, { reason: 'No transfer' });
  assert.deepEqual(await pay(second, 'initial', submit('HALF-4', 'receipt3'), 409), PROOF_USED);
  assert.deepEqual(await pay(second, 'initial', submit('HALF-3', 'receipt2'), 409), REFERENCE_USED);
});

test('after a rejection the reference is free for another order, while the file stays with its order', { skip }, async t => {
  const { call, cart, checkout } = await setup(t);
  const { order } = await checkout(await cart(), 'MOVED-1', 'receipt');
  await call('ops', 'POST', `/orders/${order.id}/payments/initial/reject`, { reason: 'No transfer' });
  await call('ops', 'POST', `/orders/${order.id}/transition`, { state: 'cancelled', reason: 'The client asked' });
  const next = await cart();
  assert.deepEqual(await checkout(next, 'MOVED-1', 'receipt', 409), PROOF_USED);
  await checkout(next, 'MOVED-1', 'receipt2');
});

test('another client’s receipt is refused without a word about them or their order', { skip }, async t => {
  const { call, cart, checkout } = await setup(t);
  const theirs = (await checkout(await cart(1, 'other'), 'THEIRS-1', 'other_receipt', 201, 'other')).order.id;
  const path = await cart();
  // Exact bodies: no owner, order, file or amount.
  assert.deepEqual(await checkout(path, 'THEIRS-1', 'receipt', 409), REFERENCE_USED);
  const file = await checkout(path, 'MINE-1', 'other_receipt', 409);
  assert.equal(file.error, 'file_not_ready');
  const { order } = await checkout(path, 'MINE-1', 'receipt');
  await call('ops', 'POST', `/orders/${order.id}/payments/initial/reject`, { reason: 'No transfer' });
  const submitted = await call('client', 'POST', `/orders/${order.id}/payments/initial/submit`, submit('MINE-1', 'other_receipt'), 404);
  assert.equal(submitted.error, 'file_not_found');
  for (const body of [file, submitted]) assert.ok(!JSON.stringify(body).includes(theirs));
});

test('an Express order and a regular order never share a receipt, a late one included', { skip }, async t => {
  const { cart, checkout } = await setup(t, store => {
    const base = store.orders[0];
    const express = { ...structuredClone(base), id: 'express', orderType: 'express', expressOrder: { version: 1, originalSupplierId: 'supplier', pickupCode: '123456', events: [] } };
    express.payments.initial = { ...express.payments.initial, reference: 'EXPRESS-1', proofFileId: 'receipt', submittedAt: AT };
    const late = { ...structuredClone(base), id: 'late', orderType: 'express', state: 'cancelled', cancelledAt: AT, cancellationReason: 'Not paid in time', cancelledBy: 'ops',
      expressOrder: { version: 1, originalSupplierId: 'supplier', pickupCode: '123456', events: [], lateReceipt: { at: AT, reference: 'LATE-1', proofFileId: 'receipt2', status: 'ops_review' } } };
    for (const order of [express, late]) order.payoutMilestones = createPayoutMilestones(order, { version: 2 });
    store.orders.push(express, late);
    store.files.find(file => file.fileId === 'receipt').references = [{ type: 'order', id: 'express', field: 'payment:initial:proof' }];
  });
  const path = await cart();
  assert.deepEqual(await checkout(path, 'NEW-1', 'receipt', 409), PROOF_USED);
  assert.deepEqual(await checkout(path, 'EXPRESS-1', 'receipt3', 409), REFERENCE_USED);
  assert.deepEqual(await checkout(path, 'LATE-1', 'receipt3', 409), REFERENCE_USED);
  await checkout(path, 'NEW-1', 'receipt3');
});

test('orders that already share a receipt stay readable, confirmable and refundable', { skip }, async t => {
  const { call, orders } = await setup(t, store => {
    const base = store.orders[0];
    const shared = ['shared_a', 'shared_b'].map((id, index) => {
      const order = { ...structuredClone(base), id, state: index ? 'initial_payment_review' : 'needs_qa', paymentStatus: index ? 'initial_payment_pending' : 'paid' };
      Object.assign(order.payments.initial, { status: index ? 'pending_confirmation' : 'confirmed', reference: 'SHARED-1', proofFileId: 'receipt', submittedAt: AT,
        ...(index ? {} : { confirmedAt: AT, confirmedBy: 'ops' }) });
      order.payoutMilestones = createPayoutMilestones(order, { version: 2 });
      return order;
    });
    store.orders.push(...shared);
    for (const [name, purpose, ownerId] of [['refund_qr', 'refund_qr', 'client'], ['refund_receipt', 'refund_receipt', 'ops']]) {
      for (const order of shared) store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'receipt')), fileId: `${name}_${order.id}`, purpose, ownerId, objectKey: `private/${name}_${order.id}` });
    }
    store.files.find(file => file.fileId === 'receipt').references = shared.map(order => ({ type: 'order', id: order.id, field: 'payment:initial:proof' }));
  });
  for (const id of ['shared_a', 'shared_b']) {
    assert.equal((await call('client', 'GET', `/orders/${id}`)).order.payments.initial.proofFileId, 'receipt');
  }
  await call('ops', 'POST', '/orders/shared_b/payments/initial/confirm', {});
  assert.deepEqual((await orders()).filter(order => order.id.startsWith('shared')).map(order => order.payments.initial.status), ['confirmed', 'confirmed']);
  for (const id of ['shared_a', 'shared_b']) {
    const totalMinor = (await orders()).find(order => order.id === id).payments.initial.amountMinor;
    let { refund } = await call('client', 'POST', `/orders/${id}/refund-requests`, { kind: 'cancellation', reason: 'Order cannot continue',
      destination: { provider: 'bank', accountName: 'Client', qrFileId: `refund_qr_${id}`, ownershipConfirmed: true } }, 201);
    ({ refund } = await call('ops', 'POST', `/refund-requests/${refund.id}/review`, { expectedVersion: refund.version, reason: 'Reviewed the order', destinationVerified: true }));
    ({ refund } = await call('ops', 'POST', `/refund-requests/${refund.id}/settle`, { expectedVersion: refund.version, reason: 'Agreed cancellation', workStopped: true,
      clientCaused: false, shopAgreement: 'No shop work started', deliveryEvidence: 'No delivery performed', shopEntitlementMinor: 0, riderEntitlementMinor: 0, totalMinor }));
    ({ refund } = await call('ops', 'POST', `/refund-requests/${refund.id}/payment-attempts`, { expectedVersion: refund.version, reason: 'Return client cash',
      destinationVerified: true, destinationRevision: 1, provider: 'bank', sourceWallet: 'ops-main' }));
    ({ refund } = await call('ops', 'POST', `/refund-requests/${refund.id}/payments`, { expectedVersion: refund.version, reason: 'Transfer completed',
      attemptId: refund.attempt.id, amountMinor: totalMinor, reference: `REFUND-${id}`, receiptFileId: `refund_receipt_${id}`, paidAt: AT }));
    assert.equal(refund.status, 'paid');
  }
});
