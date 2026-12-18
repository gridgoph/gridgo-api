import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/scheduling.js';
import { clientProgressTimeline, collectedAtShop, publicOrderFor } from '../src/operational-model.js';

// QA dev-voucherhistory-20261218: a ready Express pickup told its client "Ready for rider pickup",
// though no rider is ever called and the shop expects the client at its counter.
const AT = '2026-12-18T01:00:00.000Z';
const steps = ['supplier_assigned', 'awaiting_initial_payment', 'payment_authorized', 'production', 'supplier_self_qc', 'ready_for_dispatch'];
const timeline = steps.map((state, index) => ({ at: `2026-12-18T01:0${index}:00.000Z`, state, by: 'user_shop', note: `raw ${state}` }));
const newerHandover = { payoutPlanVersion: 4, shopHandoverVersion: 2 };

const express = (payment, extra = {}) => ({
  id: `express-${payment.method}`, clientId: 'client', supplierId: 'shop', state: 'ready_for_dispatch',
  orderType: 'express', fulfillmentMode: 'pickup', ...newerHandover, payments: {}, timeline,
  deliveryFeeMinor: 0, riderCommissionBps: 10000, supplierSubtotalMinor: 3600, serviceFeeMinor: 750, totalMinor: 4350,
  expressOrder: { version: 1, acceptFlow: 2, events: [], printSettings: [], payment }, ...extra,
});
const EXPRESS_PICKUPS = {
  'plain cash': express({ method: 'cash_at_pickup', status: 'not_submitted' }, { paymentStatus: 'cash_due', cash: { status: 'due' } }),
  'fee-only voucher': express({ method: 'cash_at_pickup', status: 'not_submitted' }, {
    paymentStatus: 'cash_due', cash: { status: 'due' }, voucher: { code: 'FEEONLY', discountMinor: 750, scope: 'service_fee' } }),
  QR: express({ method: 'manual_qr', status: 'pending_confirmation', release: { at: AT } }, { paymentStatus: 'initial_payment_pending' }),
};

const notes = (order) => Object.fromEntries(clientProgressTimeline(order).map(entry => [entry.state, entry.note]));

for (const [name, order] of Object.entries(EXPRESS_PICKUPS)) {
  test(`a ready Express pickup paid by ${name} tells its client to collect at the shop`, () => {
    assert.equal(collectedAtShop(order), true);
    const view = publicOrderFor(order, { id: 'client', role: 'client' }, fixture().store);
    const ready = view.timeline.find(entry => entry.state === 'ready_for_dispatch');
    assert.equal(ready.note, 'Ready for pickup at the shop');
    assert.ok(view.timeline.every(entry => !/rider|office|dispatch/i.test(entry.note)), JSON.stringify(view.timeline));
    // The shop's own history is its own record, untouched by the client's words.
    const shop = publicOrderFor(order, { id: 'shop', role: 'supplier' }, fixture().store);
    assert.equal(shop.timeline.find(entry => entry.state === 'ready_for_dispatch')?.note, 'raw ready_for_dispatch');
  });
}

test('an Express pickup from before the newer handover is still collected at the shop', () => {
  const older = { ...EXPRESS_PICKUPS['plain cash'], payoutPlanVersion: 1, shopHandoverVersion: undefined };
  assert.equal(notes(older).ready_for_dispatch, 'Ready for pickup at the shop');
  assert.equal(notes(older).supplier_self_qc, 'Checking and packing your order');
});

test('the older contained pickup (client at the shop counter) reads as shop pickup too', () => {
  const contained = { id: 'contained', clientId: 'client', state: 'ready_for_dispatch', fulfillmentMode: 'pickup',
    paymentPlan: 'pickup_full_online', timeline };
  assert.equal(collectedAtShop(contained), true);
  assert.equal(notes(contained).ready_for_dispatch, 'Ready for pickup at the shop');
});

test('delivery and GRIDGO Office pickup keep their rider wording unchanged', () => {
  const regular = (fulfillmentMode, extra = {}) => ({ id: `regular-${fulfillmentMode}`, clientId: 'client', state: 'ready_for_dispatch',
    fulfillmentMode, ...newerHandover, payoutPlanVersion: 3, timeline, ...extra });
  const cases = {
    'regular delivery': regular('delivery'),
    'GRIDGO Office pickup': regular('pickup'),
    'Express delivery': { ...EXPRESS_PICKUPS.QR, fulfillmentMode: 'delivery' },
  };
  for (const [name, order] of Object.entries(cases)) {
    assert.equal(collectedAtShop(order), false, name);
    assert.deepEqual(notes(order), {
      supplier_assigned: 'Print shop assigned', awaiting_initial_payment: 'Waiting for payment',
      payment_authorized: 'Ready for production', production: 'In production',
      supplier_self_qc: 'Checking your finished order', ready_for_dispatch: 'Ready for rider pickup',
    }, name);
  }
  // On the older handover, both keep the plain labels.
  assert.equal(notes(regular('pickup', { shopHandoverVersion: undefined })).ready_for_dispatch, 'Ready for dispatch');
  assert.equal(notes(regular('delivery', { payoutPlanVersion: 1 })).ready_for_dispatch, 'Ready for dispatch');
});
