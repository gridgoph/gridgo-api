import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { routeOrderMatch } from '../src/order-match-routes.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { cancelVoucherReservations, issueVoucher } from '../src/vouchers.js';
import { runShopSettlement } from '../src/shop-money.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const skip = !process.env.DATABASE_URL;
const resetTables = 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE';
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const check = (response, status) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

test.after(async () => {
  if (skip) return;
  const db = createDatabase(process.env);
  try { await resetDatabase(db, resetTables); } finally { await db.close(); }
});

/** One accept-first pickup order with a reserved voucher, at a shop that takes counter cash. */
async function placeOrder(t, { voucherMinor = 500, coversOrderTotal = false, weekly = false, replacement = false, pin = false, held = false } = {}) {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await resetDatabase(db, resetTables);
  const store = fixture();
  Object.assign(store, { orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [], taxonomy: defaultTaxonomy() });
  for (const service of store.supplierServices) service.categoryCode = 'document_publication';
  for (const item of store.catalogItems) {
    Object.assign(item, { subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page', printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  }
  if (replacement) {
    // Both shops list the same options, so a shop recovery offers the second one at the same price.
    for (const item of store.catalogItems) {
      for (const [n, name, label] of [[0, 'Size', 'A4'], [1, 'Colour', 'Black and white'], [2, 'Sides', 'One side']]) {
        const group = `${item.id}_group_${n}`;
        store.catalogOptionGroups.push({ id: group, catalogItemId: item.id, name, kind: 'spec', required: false, selectionMode: 'single', sortOrder: n,
          version: 1, createdAt: AT, updatedAt: AT });
        store.catalogOptions.push({ id: `${group}_option`, optionGroupId: group, label, priceModifierMinor: 0, priceMultiplierBps: null, active: true,
          sortOrder: 0, createdAt: AT, updatedAt: AT });
      }
    }
    store.supplierProfiles.find(row => row.userId === 'replacement').shop = { lat: 7.062, lng: 125.601, label: 'Second counter' };
  }
  store.settings.cash = { ...(store.settings.cash || {}), enabled: true };
  if (held) store.settings.heldPayments = { enabled: true };
  if (weekly) store.settings.shopMoney = { ...(store.settings.shopMoney || {}), weeklyNettingEnabled: true };
  store.shopMoneyEvents = ['supplier', 'replacement'].map(supplierId => ({ id: `vc_${supplierId}`, key: `vc_${supplierId}`, kind: 'policy', supplierId, at: AT,
    data: { counterCashEnabled: true, version: 1 } }));
  const file = { ownerId: 'client', state: 'ready', size: 100, createdAt: AT };
  store.files.push({ ...file, references: [], fileId: 'vc_art', purpose: 'artwork', objectKey: 'client/vc.pdf', originalFilename: 'vc.pdf',
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', detected: { pageCount: 12 }, artworkCheck: { status: 'passed' } });
  store.files.push({ ...file, references: [], fileId: 'vc_proof', purpose: 'payment_proof', objectKey: 'client/vc.jpg', originalFilename: 'vc.jpg',
    declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg' });
  const campaign = { id: 'VCASH', code: 'VCASH', name: 'Cash voucher', mode: 'assigned', status: 'active', valueMinor: voucherMinor,
    totalLimit: 10, perAccountLimit: 1, validityDays: 7, createdAt: AT, updatedAt: AT, ...(coversOrderTotal ? { coversOrderTotal: true } : {}) };
  store.voucherCampaigns.push(campaign);
  const voucherId = issueVoucher(store, campaign, 'client', { id, at: AT }).voucher.id;
  // The voucher exists before the order in production; the order guard looks it up.
  await db.transaction(() => saveStore(db, store));
  const call = (pathname, body) => routeOrderMatch({ req: { method: 'POST' }, url: new URL(pathname, 'http://test'), store,
    user: store.users.find(row => row.id === actors.client.id), readBody: async () => body, id, now: () => AT });
  const draft = check(await call('/express/drafts', { acceptFirst: true, supplierId: 'supplier', location: { lat: 7.06, lng: 125.6 }, fulfillmentMode: 'pickup',
    files: [{ fileId: 'vc_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }] }), 201);
  check(await call(`/me/carts/${draft.cartId}/voucher`, { voucherId }), 200);
  const placed = check(await call(`/me/carts/${draft.cartId}/checkout`, { looksRight: true, expressConfirmation: draft.confirmation,
    ...(pin ? { expressPickupPin: 'on_my_way' } : {}) }), 201);
  await db.transaction(() => saveStore(db, store));
  const orderId = placed.order.id;
  const state = async () => {
    const loaded = await loadStore(db);
    const order = loaded.orders.find(row => row.id === orderId);
    return { store: loaded, order, voucher: loaded.vouchers.find(row => row.id === voucherId),
      reservation: loaded.voucherReservations.find(row => row.data.orderIds?.includes(orderId)),
      redemptions: loaded.voucherRedemptions.filter(row => row.voucherId === voucherId),
      ledger: loaded.voucherLedger.filter(row => row.voucherId === voucherId).map(row => row.kind),
      counter: loaded.shopMoneyEvents.filter(row => row.key === `counter:${orderId}`) };
  };
  const edit = change => db.transaction(async () => { const loaded = await loadStore(db); change(loaded, loaded.orders.find(row => row.id === orderId)); await saveStore(db, loaded); });
  return { db, orderId, voucherId, path: `/orders/${orderId}`, state, edit };
}


const CASH = { method: 'cash_at_pickup' };
async function chooseCash(t, options) {
  const o = await placeOrder(t, options);
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await api('client', 'POST', `${o.path}/express/pay`, CASH), 200);
  return { ...o, api };
}
const ready = (api, o, shop = 'supplier') => api(shop, 'POST', `${o.path}/transition`, { state: 'ready_for_dispatch' });
async function pickup(api, o, shop = 'supplier') {
  const { order } = await o.state();
  return api(shop, 'POST', `${o.path}/express/pickup`, { code: order.expressOrder.pickupCode, cashReceived: true });
}
/** The shape of an older order: cash was chosen but the voucher is still only reserved. */
async function reservedCash(t) {
  const o = await placeOrder(t);
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  await o.edit((store, order) => {
    order.paymentMethod = 'counter_cash'; order.paymentStatus = 'cash_due'; order.state = 'payment_authorized';
    Object.assign(order.payments.initial, { method: 'cash', submittedAt: at(30) });
    order.clientPayment = { ...(order.clientPayment || {}), methods: ['counter_cash', 'voucher'], settlement: 'daily' };
    order.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(30) };
  });
  check(await ready(api, o), 200);
  assert.equal((await o.state()).reservation.status, 'reserved');
  return { ...o, api };
}
function assertUsedOnce(s) {
  assert.equal(s.voucher.status, 'used');
  assert.deepEqual(s.redemptions.map(row => [row.status, row.amountMinor]), [['consumed', 500]]);
  assert.equal(s.ledger.filter(kind => kind === 'redeemed').length, 1);
}
/** Printing 3600 + fee 750 - voucher 500: the shop takes 3850, keeps 3600 and owes GRIDGO 250. */
function assertHandedOver(s) {
  assert.ok(s.order.expressOrder.pickedUpAt);
  assert.deepEqual([s.order.totalMinor, s.order.payments.initial.status, s.order.payments.initial.confirmationSource, s.order.payments.initial.amountReceivedMinor],
    [3850, 'confirmed', 'counter_cash', 3850]);
  assertUsedOnce(s);
  assert.deepEqual(s.counter.map(row => [row.data.amountMinor, row.data.shareMinor]), [[3850, 250]]);
}

test('a voucher order paid in cash at pickup is handed over and uses its voucher once', { skip }, async t => {
  const o = await chooseCash(t);
  // Choosing cash uses the voucher: this stored state is the one orders are stuck in today.
  assertUsedOnce(await o.state());
  check(await ready(o.api, o), 200);
  const { order } = await o.state();
  assert.equal(check(await o.api('supplier', 'POST', `${o.path}/express/pickup`, { code: order.expressOrder.pickupCode }), 409).error, 'express_cash_confirmation_required');
  const both = await Promise.all([pickup(o.api, o), pickup(o.api, o)]);
  assert.deepEqual(both.map(row => row.status), [200, 200]);
  check(await pickup(o.api, o), 200);
  assertHandedOver(await o.state());
});

test('a voucher order paid in cash is handed over with the pickup PIN', { skip }, async t => {
  const o = await chooseCash(t, { pin: true });
  check(await ready(o.api, o), 200);
  check(await o.api('client', 'POST', `${o.path}/express/on-my-way`, {}), 200);
  const { code } = (await o.state()).order.expressOrder.pickupPin;
  check(await o.api('supplier', 'POST', `${o.path}/express/pickup`, { code, cashReceived: true }), 200);
  const s = await o.state();
  assertHandedOver(s);
  assert.deepEqual([s.order.expressOrder.pickupHandover.method, s.order.expressOrder.pickupHandover.cashReceived], ['pickup_pin', true]);
});

test('a stuck order is handed over after its voucher has expired, because it was used in time', { skip }, async t => {
  const o = await chooseCash(t);
  check(await ready(o.api, o), 200);
  const later = await apiForTest(t, domainClockEnv(at(8 * 86400)));
  check(await pickup(later, o), 200);
  assertHandedOver(await o.state());
});

test('an older cash order whose voucher is only reserved still uses it at pickup', { skip }, async t => {
  const o = await reservedCash(t);
  assert.equal((await o.state()).redemptions.length, 0);
  check(await pickup(o.api, o), 200);
  assertHandedOver(await o.state());
});

for (const [name, start, change] of [
  ['used by another order', reservedCash, (store, order) => {
    const reservation = store.voucherReservations.find(row => row.data.orderIds.includes(order.id));
    const voucher = store.vouchers.find(row => row.id === reservation.voucherId);
    reservation.status = 'released'; voucher.status = 'used';
    const other = { ...structuredClone(reservation), id: 'vres_other', status: 'consumed', data: { orderIds: ['ord_other'], amountMinor: 500 } };
    store.voucherReservations.push(other);
    store.voucherRedemptions.push({ id: 'vrd_other', voucherId: voucher.id, reservationId: other.id, clientId: 'client', amountMinor: 500, status: 'consumed',
      createdAt: at(40), data: { orderIds: ['ord_other'] } });
  }],
  ['given back', chooseCash, (store, order) => {
    store.vouchers.find(row => row.id === order.voucher.id).status = 'available';
    store.voucherRedemptions.find(row => row.voucherId === order.voucher.id).status = 'restored';
  }],
]) {
  test(`a voucher ${name} is still refused at pickup and nothing changes`, { skip }, async t => {
    const o = await start(t);
    if (start === chooseCash) check(await ready(o.api, o), 200);
    await o.edit(change);
    const before = await o.state();
    assert.equal(check(await pickup(o.api, o), 409).error, 'voucher_expired_or_unavailable');
    const after = await o.state();
    assert.equal(after.order.expressOrder.pickedUpAt ?? null, null);
    assert.equal(after.order.payments.initial.status, 'not_submitted');
    assert.deepEqual([after.voucher, after.redemptions, after.counter], [before.voucher, before.redemptions, []]);
  });
}

test('an older cash order placed before its voucher expired still uses it at pickup', { skip }, async t => {
  const o = await reservedCash(t);
  await o.edit((store, order) => { store.vouchers.find(row => row.id === order.voucher.id).expiresAt = at(20); });
  check(await pickup(o.api, o), 200);
  assertHandedOver(await o.state());
});

test('an Express receipt is confirmed a day later with the voucher its order holds', { skip }, async t => {
  const o = await placeOrder(t);
  await o.edit(store => { store.settings.expressCheckout = { ...(store.settings.expressCheckout || {}), manualQrInstantMaxMinor: 100 }; });
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await payQr({ ...o, api }), 200);
  assert.equal((await o.state()).order.state, 'initial_payment_review');
  const later = await apiForTest(t, domainClockEnv(at(86400)));
  check(await later('ops', 'POST', `${o.path}/payments/initial/confirm`, {}), 200);
  assertUsedOnce(await o.state());
});

test('an Express order whose payment time is over gives back a voucher that was only held', { skip }, async t => {
  const o = await placeOrder(t);
  const early = await apiForTest(t, domainClockEnv(at(30)));
  check(await early('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  // The timer compares with the database clock, so the window has to be over on both clocks.
  await o.edit((store, order) => { order.expressOrder.payBy = at(60); });
  await apiForTest(t, { ...domainClockEnv(at(3600)), GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' });
  await until(async () => (await o.state()).order.state === 'cancelled');
  const s = await o.state();
  assert.deepEqual([s.voucher.status, s.reservation.status, s.ledger], ['available', 'released', ['issued', 'reserved', 'released']]);
});

for (const stuck of [false, true]) test(`cancelling an Express request before paying leaves the voucher free${stuck ? ', also when its hold had ended by time' : ''}`, { skip }, async t => {
  const o = await placeOrder(t);
  const api = await apiForTest(t, domainClockEnv(at(30)));
  if (stuck) await o.edit(store => Object.assign(store.voucherReservations[0], { status: 'released' }));
  check(await api('client', 'POST', `${o.path}/express/cancel`, {}), 200);
  const s = await o.state();
  assert.deepEqual([s.order.state, s.order.cancelledBy, s.voucher.status, s.ledger.includes('client_fault')], ['cancelled', 'client', 'available', false]);
});

test('an Express order that moves after 30 minutes takes its held voucher to the next shop', { skip }, async t => {
  const o = await placeOrder(t, { replacement: true });
  await apiForTest(t, domainClockEnv(at(2400)));
  const nextOrder = async () => (await o.state()).store.orders.find(row => row.expressOrder?.previousOrderId === o.orderId);
  await until(nextOrder);
  const next = await nextOrder(), s = await o.state();
  assert.deepEqual([s.order.state, next.totalMinor, next.voucher.id], ['cancelled', 3850, o.voucherId]);
  assert.deepEqual(s.store.voucherReservations.filter(row => row.status === 'reserved').map(row => row.data.orderIds), [[next.id]]);
});

test('a voucher that pays part of the shop price closes cash, keeps QR, and stops an order that already chose cash', { skip }, async t => {
  const o = await placeOrder(t, { voucherMinor: 2000, coversOrderTotal: true, pin: true });
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  const view = async () => check(await api('client', 'GET', o.path), 200).order.expressOrder.payment.options;
  const closed = options => {
    const [cash, qr] = ['cash_at_pickup', 'qr_ph'].map(method => options.methods.find(row => row.method === method));
    assert.deepEqual([cash.available, cash.reason, qr.available, options.defaultMethod], [false, 'voucher_qr_only', true, 'qr_ph']);
  };
  closed(await view());
  let { order } = await o.state();
  assert.deepEqual([order.totalMinor, order.voucherSupplierMinor], [2350, 1250]);
  // A Pay window saved before the fix offered cash: it is shown closed and refused.
  await o.edit((store, row) => {
    row.expressOrder.paymentOptions.defaultMethod = 'cash_at_pickup';
    Object.assign(row.expressOrder.paymentOptions.methods.find(method => method.method === 'cash_at_pickup'), { available: true, reason: null });
  });
  closed(await view());
  assert.equal(check(await api('client', 'POST', `${o.path}/express/pay`, CASH), 409).error, 'express_cash_unavailable');
  assert.equal((await o.state()).reservation.status, 'reserved');
  // Cash chosen before the fix: no handover, so the shop is not left short, and no cash is recorded.
  await o.edit((store, row) => {
    row.paymentMethod = 'counter_cash'; row.paymentStatus = 'cash_due'; row.state = 'ready_for_dispatch';
    Object.assign(row.payments.initial, { method: 'cash', submittedAt: at(30) });
    row.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(30) };
    row.expressOrder.onMyWay = { at: at(30), updatedAt: at(30), walkMinutes: 5, clientLabel: 'A client' };
    row.expressOrder.pickupPin = { code: '123456', issuedAt: at(30), failedAttempts: 0, totalFailedAttempts: 0 };
    const reservation = store.voucherReservations.find(item => item.data.orderIds.includes(row.id));
    reservation.status = 'consumed'; store.vouchers.find(item => item.id === row.voucher.id).status = 'used';
    store.voucherRedemptions.push({ id: 'vrd_covers', voucherId: row.voucher.id, reservationId: reservation.id, clientId: 'client', amountMinor: 2000,
      status: 'consumed', createdAt: at(30), data: { orderIds: [row.id] } });
  });
  const refused = check(await pickup(api, o), 409);
  assert.equal(refused.error, 'express_voucher_cash_unavailable');
  assert.match(refused.message, /Do not take cash/);
  ({ order } = await o.state());
  assert.deepEqual([order.state, order.payments.initial.status, (await o.state()).counter.length], ['ready_for_dispatch', 'not_submitted', 0]);
  // Nobody is asked for cash and no PIN is given, even when the client was already on the way.
  for (const [who, path] of [['client', 'on-my-way'], ['ops', 'pickup-pin/reset']]) {
    assert.equal(check(await api(who, 'POST', `${o.path}/express/${path}`, who === 'ops' ? { reason: 'New PIN' } : {}), 409).error, 'express_voucher_cash_unavailable');
  }
  const asked = async who => check(await api(who, 'GET', o.path), 200).order;
  const [shopView, clientView] = [await asked('supplier'), await asked('client')];
  assert.equal(shopView.expressOrder.counterCollection, undefined);
  assert.equal(clientView.expressOrder.pickupPin, undefined);
  assert.equal(clientView.tracker.pickup.onMyWayAvailable, false);
  // Staff cannot cancel a printed order. They start a GRIDGO-caused recovery, and the client closes it.
  assert.equal(check(await api('ops', 'POST', `${o.path}/transition`, { state: 'cancelled', reason: 'Voucher' }), 409).error, 'transition_not_allowed');
  check(await api('ops', 'POST', `${o.path}/shop-recovery/start`, { cause: 'gridgo', reason: 'The voucher cannot be paid in cash' }), 200);
  const recoveryId = (await o.state()).order.shopRecovery.id;
  assert.equal((await api('ops', 'POST', `${o.path}/shop-recovery/refund`, { recoveryId })).status, 403);
  check(await api('client', 'POST', `${o.path}/shop-recovery/refund`, { recoveryId }), 200);
  const s = await o.state();
  assert.deepEqual([s.order.state, s.voucher.status, s.redemptions[0].status], ['cancelled', 'available', 'restored']);
  assert.deepEqual(check(await api('supplier', 'GET', '/me/shop-failures'), 200).events, []);
});

/** A PIN order that chose cash before cash was closed for vouchers that pay part of the shop price. */
async function blockedCashOrder(t, { pinIssued }) {
  const o = await placeOrder(t, { voucherMinor: 2000, coversOrderTotal: true, pin: true });
  o.api = await apiForTest(t, domainClockEnv(at(30)));
  check(await o.api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  await o.edit((store, row) => {
    row.paymentMethod = 'counter_cash'; row.paymentStatus = 'cash_due'; row.state = 'ready_for_dispatch';
    Object.assign(row.payments.initial, { method: 'cash', submittedAt: at(30) });
    row.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(30) };
    if (pinIssued) {
      row.expressOrder.onMyWay = { at: at(30), updatedAt: at(30), walkMinutes: 5, clientLabel: 'A client' };
      // Wrong tries were made at the counter, so the client app would have said the PIN is being reset.
      row.expressOrder.pickupPin = { code: '123456', issuedAt: at(30), failedAttempts: 2, totalFailedAttempts: 2 };
    }
    const reservation = store.voucherReservations.find(item => item.data.orderIds.includes(row.id));
    reservation.status = 'consumed'; store.vouchers.find(item => item.id === row.voucher.id).status = 'used';
    // A counter teammate of the shop reads it as staff.
    store.shopMemberships.push({ shopId: 'supplier', userId: 'other', role: 'staff', status: 'active', createdAt: AT, updatedAt: AT });
    store.voucherRedemptions.push({ id: 'vrd_blocked', voucherId: row.voucher.id, reservationId: reservation.id, clientId: 'client', amountMinor: 2000,
      status: 'consumed', createdAt: at(30), data: { orderIds: [row.id] } });
  });
  return o;
}
const blockedField = (nextStep, recovery = null) => ({ reason: 'voucher_pays_shop', code: 'express_voucher_cash_unavailable', nextStep, recovery });

for (const pinIssued of [false, true]) test(`an order that cannot be paid in cash says so in every projection and asks for nothing, PIN ${pinIssued ? 'issued' : 'not issued'}`, { skip }, async t => {
  const o = await blockedCashOrder(t, { pinIssued });
  const read = async who => check(await o.api(who, 'GET', o.path), 200).order;
  const [client, shop, ops] = [await read('client'), await read('supplier'), await read('ops')];
  const field = row => { const { message, ...rest } = row; assert.ok(message.length > 20); return rest; };
  // One explicit field, in the order and in the tracker.
  assert.deepEqual(field(client.expressOrder.voucherCashBlocked), blockedField('wait_for_gridgo'));
  assert.deepEqual(field(client.tracker.pickup.voucherCashBlocked), blockedField('wait_for_gridgo'));
  assert.deepEqual(field(shop.expressOrder.voucherCashBlocked), blockedField('do_not_hand_over'));
  assert.deepEqual(field(ops.expressOrder.voucherCashBlocked), blockedField('start_gridgo_recovery'));
  const teammate = check(await o.api('other', 'GET', o.path, null, { headers: { 'X-GRIDGO-Role': 'supplier', 'X-GRIDGO-Shop-Id': 'supplier' } }), 200).order;
  assert.deepEqual(field(teammate.expressOrder.voucherCashBlocked), blockedField('do_not_hand_over'));
  assert.deepEqual(field(teammate.tracker.pickup.voucherCashBlocked), blockedField('do_not_hand_over'));
  assert.deepEqual([teammate.expressOrder.onMyWay, teammate.expressOrder.pickupPinIssued, teammate.expressOrder.counterCollection], [null, false, undefined]);
  // No pickup talk is offered either.
  assert.deepEqual([client.tracker.quickMessages, shop.tracker.quickMessages, teammate.tracker.quickMessages], [[], [], []]);
  // The client is asked for no cash, no on-the-way tap and no PIN, and is not told a PIN is being reset.
  const e = client.expressOrder;
  assert.deepEqual([e.payment.method, e.payment.release, e.onMyWay, e.pickupPinIssued, e.pickupPin, e.pickupPinLocked, e.pickupCode],
    [null, null, null, false, undefined, undefined, undefined]);
  assert.deepEqual(client.tracker.pickup, { handover: 'on_my_way_pin', onMyWayAvailable: false, onMyWayAt: null, walkMinutes: null,
    voucherCashBlocked: client.tracker.pickup.voucherCashBlocked });
  // The shop is shown no client on the way, no PIN state and no cash to collect.
  const s = shop.expressOrder;
  assert.deepEqual([s.onMyWay, s.pickupPinIssued, s.pickupPinLocked, s.pickupPinRetryAfter, s.counterCollection], [null, false, undefined, undefined, undefined]);
  assert.deepEqual([shop.tracker.pickup.onMyWayAt, shop.tracker.pickup.walkMinutes], [null, null]);
  // Operations still sees the facts.
  assert.equal(ops.expressOrder.payment.method, 'cash_at_pickup');
  assert.equal(ops.expressOrder.pickupPinIssued, pinIssued);
  for (const [who, path] of [['client', 'on-my-way'], ...(pinIssued ? [['ops', 'pickup-pin/reset']] : [])]) {
    assert.equal((await o.api(who, 'POST', `${o.path}/express/${path}`, who === 'ops' ? { reason: 'New PIN' } : {})).body.error, 'express_voucher_cash_unavailable');
  }
  assert.equal((await pickup(o.api, o)).body.error, 'express_voucher_cash_unavailable');
  // The way out: a GRIDGO recovery, then the client closes the order.
  check(await o.api('ops', 'POST', `${o.path}/shop-recovery/start`, { cause: 'gridgo', reason: 'The voucher cannot be paid in cash' }), 200);
  const recoveryId = (await o.state()).order.shopRecovery.id;
  const recovery = { id: recoveryId, status: 'awaiting_client' };
  assert.deepEqual(field((await read('client')).expressOrder.voucherCashBlocked), blockedField('client_closes_order', recovery));
  assert.deepEqual(field((await read('ops')).expressOrder.voucherCashBlocked), blockedField('wait_for_client', recovery));
  // The shop no longer reads the order once GRIDGO has taken it back.
  assert.equal((await o.api('supplier', 'GET', o.path)).status, 403);
  check(await o.api('client', 'POST', `${o.path}/shop-recovery/refund`, { recoveryId }), 200);
  const closed = await read('client');
  assert.equal(closed.expressOrder.voucherCashBlocked, undefined);
  assert.equal((await o.state()).voucher.status, 'available');
});

test('an older counter-code order that cannot be paid in cash shows the client no pickup code', { skip }, async t => {
  const o = await placeOrder(t, { voucherMinor: 2000, coversOrderTotal: true });
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  await o.edit((store, row) => {
    row.paymentMethod = 'counter_cash'; row.paymentStatus = 'cash_due'; row.state = 'ready_for_dispatch';
    Object.assign(row.payments.initial, { method: 'cash', submittedAt: at(30) });
    row.expressOrder.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at: at(30) };
    const reservation = store.voucherReservations.find(item => item.data.orderIds.includes(row.id));
    reservation.status = 'consumed'; store.vouchers.find(item => item.id === row.voucher.id).status = 'used';
    store.voucherRedemptions.push({ id: 'vrd_legacy', voucherId: row.voucher.id, reservationId: reservation.id, clientId: 'client', amountMinor: 2000,
      status: 'consumed', createdAt: at(30), data: { orderIds: [row.id] } });
  });
  const { order } = await o.state();
  assert.ok(order.expressOrder.pickupCode);
  assert.equal(order.expressOrder.handoverVersion, undefined);
  const client = check(await api('client', 'GET', o.path), 200).order;
  assert.equal(client.expressOrder.pickupCode, undefined);
  assert.equal(check(await api('supplier', 'GET', o.path), 200).order.expressOrder.counterCollection, undefined);
  assert.equal(check(await pickup(api, o), 409).error, 'express_voucher_cash_unavailable');
});

test('a voucher that pays part of the shop price still completes with QR', { skip }, async t => {
  const o = await placeOrder(t, { voucherMinor: 2000, coversOrderTotal: true });
  const api = await apiForTest(t, domainClockEnv(at(30)));
  check(await api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await api('client', 'POST', `${o.path}/express/pay`, { method: 'qr_ph', reference: 'VC-QR', proofFileId: 'vc_proof' }), 200);
  check(await api('ops', 'POST', `${o.path}/payments/initial/confirm`, {}), 200);
  check(await ready(api, o), 200);
  check(await pickup(api, o), 200);
  const s = await o.state();
  assert.deepEqual([s.voucher.status, s.redemptions.length, s.counter.length], ['used', 1, 0]);
});

test('staff cancelling before any cash was paid gives the used voucher back once', { skip }, async t => {
  const o = await chooseCash(t);
  assert.equal(check(await o.api('client', 'POST', `${o.path}/express/cancel`, {}), 409).error, 'express_cancel_unavailable');
  check(await o.api('ops', 'POST', `${o.path}/transition`, { state: 'cancelled', reason: 'The shop closed early' }), 200);
  const s = await o.state();
  assert.deepEqual([s.order.state, s.voucher.status, s.redemptions.map(row => row.status), s.counter.length], ['cancelled', 'available', ['restored'], 0]);
  assert.deepEqual(s.ledger, ['issued', 'reserved', 'redeemed', 'no_fault', 'restored']);
});

test('a replacement shop takes the cash: the voucher stays used once and only that shop owes the fee', { skip }, async t => {
  const o = await chooseCash(t, { replacement: true });
  check(await o.api('supplier', 'POST', `${o.path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  const recoveryId = (await o.state()).order.shopRecovery.id;
  check(await o.api('client', 'POST', `${o.path}/shop-recovery/accept`, { recoveryId }), 200);
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await o.api('client', 'POST', `${o.path}/express/pay`, CASH), 200);
  check(await ready(o.api, o, 'replacement'), 200);
  check(await pickup(o.api, o, 'replacement'), 200);
  const s = await o.state();
  assertHandedOver(s);
  assert.equal(s.counter[0].supplierId, 'replacement');
});

test('a replacement shop paid by QR: Operations confirms without using the voucher again', { skip }, async t => {
  const o = await chooseCash(t, { replacement: true });
  check(await o.api('supplier', 'POST', `${o.path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  const recoveryId = (await o.state()).order.shopRecovery.id;
  check(await o.api('client', 'POST', `${o.path}/shop-recovery/accept`, { recoveryId }), 200);
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await o.api('client', 'POST', `${o.path}/express/pay`, { method: 'qr_ph', reference: 'VC-QR', proofFileId: 'vc_proof' }), 200);
  check(await o.api('ops', 'POST', `${o.path}/payments/initial/confirm`, {}), 200);
  const s = await o.state();
  assert.equal(s.order.payments.initial.status, 'confirmed');
  assertUsedOnce(s);
});

test('the weekly settlement asks the shop for the fee left after the voucher, and a cash sale is not refunded as a transfer', { skip }, async t => {
  const o = await chooseCash(t, { weekly: true });
  check(await ready(o.api, o), 200);
  check(await pickup(o.api, o), 200);
  let s = await o.state();
  assertHandedOver(s);
  const when = at(8 * 86400);
  runShopSettlement(s.store, { at: when, id });
  const [request] = s.store.shopMoneyEvents.filter(row => row.kind === 'pay_request' && row.supplierId === 'supplier');
  assert.equal(request.data.amountMinor, 250);
  const refund = await o.api('client', 'POST', `${o.path}/refund-requests`, { kind: 'cancellation', reason: 'Changed my mind' });
  assert.equal(refund.status, 409, JSON.stringify(refund.body));
  s = await o.state();
  assertUsedOnce(s);
});

/* Every way an order can end, or move, before anything was paid. Cash was chosen at the first shop, so the voucher is used. */
const RETURNED = ['issued', 'reserved', 'redeemed', 'no_fault', 'restored'];
async function assertReturnedOnce(o) {
  const s = await o.state();
  assert.deepEqual([s.order.state, s.voucher.status, s.redemptions.map(row => row.status), s.counter.length], ['cancelled', 'available', ['restored'], 0]);
  assert.deepEqual(s.ledger, RETURNED);
  assert.equal(s.voucher.expiresAt, at(7 * 86400));
  // Later saves look at this closed order again and must add nothing.
  const before = JSON.stringify(s.store);
  cancelVoucherReservations(s.store, { id, at: at(7200) });
  assert.equal(JSON.stringify(s.store), before);
}
async function recover(o, shop, choice) {
  check(await o.api(shop, 'POST', `${o.path}/shop-cancel`, { reason: 'Printer broke' }), 200);
  const recoveryId = (await o.state()).order.shopRecovery.id;
  check(await o.api('client', 'POST', `${o.path}/shop-recovery/${choice}`, { recoveryId }), 200);
}
/** The first shop failed and the client accepted a second one, so the cash choice is cleared. */
async function atSecondShop(t, options) {
  const o = await chooseCash(t, { replacement: true, ...options });
  await recover(o, 'supplier', 'accept');
  return o;
}
async function until(read) {
  for (let n = 0; n < 100; n++) { const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('The timer did not act');
}
const payQr = o => o.api('client', 'POST', `${o.path}/express/pay`, { method: 'qr_ph', reference: 'VC-QR', proofFileId: 'vc_proof' });
const staffCancel = o => o.api('ops', 'POST', `${o.path}/transition`, { state: 'cancelled', reason: 'Could not continue' });

test('unpaid exit: staff cancel at the second shop', { skip }, async t => {
  const o = await atSecondShop(t);
  check(await staffCancel(o), 200);
  await assertReturnedOnce(o);
});

test('unpaid exit: the second shop fails and the client chooses a refund', { skip }, async t => {
  const o = await atSecondShop(t);
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  await recover(o, 'replacement', 'refund');
  await assertReturnedOnce(o);
});

for (const held of [false, true]) test(`unpaid exit: a QR receipt is rejected after the second shop failed, held payments ${held ? 'on' : 'off'}`, { skip }, async t => {
  const o = await atSecondShop(t, { held });
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await payQr(o), 200);
  check(await o.api('replacement', 'POST', `${o.path}/shop-cancel`, { reason: 'No paper' }), 200);
  // The receipt may be real money, so nothing returns while it waits.
  assertUsedOnce(await o.state());
  check(await o.api('ops', 'POST', `${o.path}/payments/initial/reject`, { reason: 'No transfer arrived' }), 200);
  const { order } = await o.state();
  if (order.state !== 'cancelled') check(await o.api('client', 'POST', `${o.path}/shop-recovery/refund`, { recoveryId: order.shopRecovery.id }), 200);
  assert.equal(order.state === 'cancelled', held);
  await assertReturnedOnce(o);
});

test('unpaid exit: the payment time runs out at the second shop', { skip }, async t => {
  const o = await atSecondShop(t);
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  // The timer compares with the database clock, so the window has to be over on both clocks.
  await o.edit((store, order) => { order.expressOrder.payBy = at(60); });
  const api = await apiForTest(t, { ...domainClockEnv(at(3600)), GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' });
  await until(async () => (await o.state()).order.state === 'cancelled');
  await assertReturnedOnce({ ...o, api });
});

test('unpaid exit: the second shop declines and no shop is left', { skip }, async t => {
  const o = await atSecondShop(t);
  await o.edit((store, order) => { order.expressOrder.routing.roundAsked = 3; });
  check(await o.api('replacement', 'POST', `${o.path}/express/decline`, { reason: 'No paper' }), 200);
  assert.equal((await o.state()).order.expressOrder.reroute.status, 'exhausted');
  const api = await apiForTest(t, domainClockEnv(at(3600)));
  await until(async () => (await o.state()).order.state === 'cancelled');
  await assertReturnedOnce({ ...o, api });
});

/** The second shop declines while another shop can take the print. */
async function declineToNextShop(o) {
  await o.edit((store, order) => { order.expressOrder.routing.triedSupplierIds = ['replacement']; });
  check(await o.api('replacement', 'POST', `${o.path}/express/decline`, { reason: 'No paper' }), 200);
  const { store, order } = await o.state();
  return { order, next: store.orders.find(row => row.expressOrder?.previousOrderId === o.orderId) };
}

test('unpaid move: the next shop keeps the discount and is the only order holding the voucher', { skip }, async t => {
  const o = await atSecondShop(t);
  const { order, next } = await declineToNextShop(o);
  assert.deepEqual([order.state, order.expressOrder.reroute.nextOrderId], ['cancelled', next.id]);
  assert.deepEqual([next.totalMinor, next.voucherDiscountMinor, next.voucher.id], [3850, 500, o.voucherId]);
  const held = (await o.state()).store.voucherReservations.filter(row => row.status === 'reserved');
  assert.deepEqual(held.map(row => row.data.orderIds), [[next.id]]);
  // The moved order can then be paid in cash and handed over, with one use in the end.
  const path = `/orders/${next.id}`;
  check(await o.api(next.supplierId, 'POST', `${path}/express/accept`, {}), 200);
  check(await o.api('client', 'POST', `${path}/express/pay`, CASH), 200);
  check(await ready(o.api, { path }, next.supplierId), 200);
  check(await o.api(next.supplierId, 'POST', `${path}/express/pickup`, { code: next.expressOrder.pickupCode, cashReceived: true }), 200);
  const s = await o.state();
  assert.equal(s.voucher.status, 'used');
  assert.deepEqual(s.redemptions.map(row => [row.status, row.data.orderIds]).sort(), [['consumed', [next.id]], ['restored', [o.orderId]]]);
});

test('unpaid move: a voucher that expired meanwhile never moves the order at a higher price without asking', { skip }, async t => {
  const o = await atSecondShop(t);
  await o.edit((store, order) => { store.vouchers.find(row => row.id === order.voucher.id).expiresAt = at(20); });
  const { order, next } = await declineToNextShop(o);
  assert.equal(next, undefined);
  assert.deepEqual([order.state, order.expressOrder.reroute.status, order.expressOrder.reroute.candidate.totalMinor], ['supplier_assigned', 'price_check', 4350]);
  check(await staffCancel(o), 200);
  const s = await o.state();
  assert.deepEqual([s.voucher.status, s.redemptions[0].status, s.ledger.at(-1)], ['used', 'consumed', 'no_fault']);
});

/** The first shop now charges 400 a page: 12 pages 4800 + fee 1000 = 5800, or 5300 with the voucher. */
const dearerFirstShop = o => o.edit(store => { for (const item of store.catalogItems.filter(row => row.supplierId === 'supplier')) item.basePriceMinor = 400; });
async function assertMovedWithVoucher(o, totalMinor) {
  const s = await o.state();
  const next = s.store.orders.find(row => row.expressOrder?.previousOrderId === o.orderId);
  assert.deepEqual([s.order.state, next.supplierId, next.totalMinor, next.voucherDiscountMinor, next.voucher.id], ['cancelled', 'supplier', totalMinor, 500, o.voucherId]);
  assert.deepEqual(s.store.voucherReservations.filter(row => row.status === 'reserved').map(row => row.data.orderIds), [[next.id]]);
}

test('unpaid move: a dearer next shop is offered with the voucher, and that price is accepted', { skip }, async t => {
  const o = await atSecondShop(t);
  await dearerFirstShop(o);
  const { order, next } = await declineToNextShop(o);
  assert.equal(next, undefined);
  const { status, candidate } = order.expressOrder.reroute;
  assert.deepEqual([status, candidate.supplierId, candidate.totalMinor, candidate.previousTotalMinor], ['price_check', 'supplier', 5300, 3850]);
  check(await o.api('client', 'POST', `${o.path}/express/reroute`, { action: 'accept', expectedTotalMinor: candidate.totalMinor }), 200);
  await assertMovedWithVoucher(o, 5300);
});

test('unpaid move: a dearer shop picked from the reroute map is priced with the voucher', { skip }, async t => {
  const o = await atSecondShop(t);
  await dearerFirstShop(o);
  await declineToNextShop(o);
  await o.edit((store, order) => { Object.assign(order.expressOrder.reroute, { status: 'discussion_map', expiresAt: at(3600) }); });
  const { shops } = check(await o.api('client', 'GET', `${o.path}/express/reroute/shops`), 200);
  const shop = shops.find(row => row.supplierId === 'supplier');
  assert.equal(shop.quote.totalMinor, 5300);
  check(await o.api('client', 'POST', `${o.path}/express/reroute`, { action: 'pick', supplierId: 'supplier', expectedTotalMinor: shop.quote.totalMinor }), 200);
  await assertMovedWithVoucher(o, 5300);
});

for (const flag of ['testerRewardVoided', 'referralCancelled']) test(`unpaid move: a voucher marked ${flag} never moves the order at a higher price without asking`, { skip }, async t => {
  const o = await atSecondShop(t);
  await o.edit((store, order) => { store.vouchers.find(row => row.id === order.voucher.id).data[flag] = true; });
  const { order, next } = await declineToNextShop(o);
  assert.equal(next, undefined);
  assert.deepEqual([order.state, order.expressOrder.reroute.status, order.expressOrder.reroute.candidate.totalMinor], ['supplier_assigned', 'price_check', 4350]);
});

test('orders cancelled before this rule are left as they are by later saves', { skip }, async t => {
  const o = await atSecondShop(t);
  // Cancelled unpaid before the rule existed: the voucher stayed used and nothing was decided.
  await o.edit((store, order) => { Object.assign(order, { state: 'cancelled', cancelledAt: at(40), cancelledBy: 'ops', cancellationReason: 'Old cancel' }); });
  const before = await o.state();
  // Any later full save, here an admin adding a campaign.
  check(await o.api('admin', 'POST', '/admin/voucher-campaigns', { name: 'Later', mode: 'assigned', valueMinor: 100, totalLimit: 1, validityDays: 7 }), 201);
  const after = await o.state();
  assert.deepEqual([after.voucher.status, after.redemptions, after.ledger], [before.voucher.status, before.redemptions, before.ledger]);
  assert.deepEqual([after.voucher.status, after.redemptions.map(row => row.status)], ['used', ['consumed']]);
  assert.equal(after.store.auditLog.filter(row => row.entityId === o.voucherId).length, before.store.auditLog.filter(row => row.entityId === o.voucherId).length);
});

test('a staff member who is also the order\u2019s client cancels as staff: the voucher returns', { skip }, async t => {
  const o = await atSecondShop(t);
  await o.edit((store, order) => { order.clientId = 'ops'; store.vouchers.find(row => row.id === order.voucher.id).clientId = 'ops';
    for (const row of store.voucherRedemptions.filter(r => r.voucherId === order.voucher.id)) row.clientId = 'ops'; });
  check(await staffCancel(o), 200);
  const s = await o.state();
  assert.deepEqual([s.order.cancelledBy, s.voucher.status, s.redemptions.map(row => row.status), s.ledger.at(-1)], ['ops', 'available', ['restored'], 'restored']);
});

test('unpaid exit: the client refuses a deadline change and no money can be refunded', { skip }, async t => {
  const o = await chooseCash(t);
  check(await o.api('supplier', 'POST', `${o.path}/transition`, { state: 'production' }), 200);
  const { order } = await o.state();
  const proposedReadyBy = new Date(Date.parse(order.readyBy || order.promisedDate || order.deadline) + 86400000).toISOString();
  const { request } = check(await o.api('supplier', 'POST', `${o.path}/reschedule-request`, { reason: 'Printer is slow', proposedReadyBy }), 201);
  check(await o.api('client', 'POST', `${o.path}/reschedule-request/answer`, { requestId: request.id, answer: 'decline' }), 200);
  assert.equal((await o.api('client', 'POST', `${o.path}/reschedule-request/refund`, { requestId: request.id })).status, 409);
  assertUsedOnce(await o.state());
  // The order waits for Operations, who settle the deadline before the order can be closed.
  check(await o.api('ops', 'POST', `${o.path}/reschedule-request/resolve`, { requestId: request.id, reason: 'The client will not wait' }), 200);
  await recover(o, 'supplier', 'refund');
  await assertReturnedOnce(o);
});

test('unpaid exit: a reserved voucher also returns when the client refuses a replacement', { skip }, async t => {
  const o = await placeOrder(t);
  o.api = await apiForTest(t, domainClockEnv(at(30)));
  check(await o.api('supplier', 'POST', `${o.path}/express/accept`, {}), 200);
  await recover(o, 'supplier', 'refund');
  const s = await o.state();
  assert.deepEqual([s.order.state, s.voucher.status, s.reservation.status, s.ledger], ['cancelled', 'available', 'released', ['issued', 'reserved', 'released']]);
});

test('the client ending the order forfeits the used voucher, also after a client-caused recovery', { skip }, async t => {
  const o = await atSecondShop(t);
  check(await o.api('client', 'POST', `${o.path}/express/cancel`, {}), 200);
  const s = await o.state();
  assert.deepEqual([s.order.state, s.voucher.status, s.redemptions[0].status, s.ledger.at(-1)], ['cancelled', 'used', 'consumed', 'client_fault']);
  const p = await chooseCash(t);
  check(await p.api('ops', 'POST', `${p.path}/shop-recovery/start`, { cause: 'client', reason: 'The client asked to stop' }), 200);
  check(await p.api('client', 'POST', `${p.path}/shop-recovery/refund`, { recoveryId: (await p.state()).order.shopRecovery.id }), 200);
  const c = await p.state();
  assert.deepEqual([c.order.state, c.voucher.status, c.ledger.at(-1)], ['cancelled', 'used', 'client_fault']);
});

test('confirmed QR money keeps the voucher used until the refund workflow decides', { skip }, async t => {
  const o = await atSecondShop(t);
  check(await o.api('replacement', 'POST', `${o.path}/express/accept`, {}), 200);
  check(await payQr(o), 200);
  check(await o.api('ops', 'POST', `${o.path}/payments/initial/confirm`, {}), 200);
  await recover(o, 'replacement', 'refund');
  const s = await o.state();
  assertUsedOnce(s);
  assert.equal(s.store.refundRequests.filter(row => row.orderId === o.orderId).length, 1);
  assert.equal(s.ledger.at(-1), 'redeemed');
});

test('guarded pickup PIN reset serializes competing Operations requests even at the same timestamp', { skip }, async t => {
  const o = await chooseCash(t, { pin: true });
  check(await ready(o.api, o), 200);
  const route = o.path + '/express/';
  const read = async actor => check(await o.api(actor, 'GET', o.path), 200).order;
  const issued = check(await o.api('client', 'POST', route + 'on-my-way', {}), 200).expressOrder.pickupPin;
  await o.edit((_store, order) => { order.expressOrder.pickupPin.totalFailedAttempts = 9; });
  const wrong = issued === '000000' ? '111111' : '000000';
  check(await o.api('supplier', 'POST', route + 'pickup', { code: wrong, cashReceived: true }), 423);
  const locked = await read('ops');
  assert.equal(locked.expressOrder.pickupPinLocked, true);
  assert.equal(locked.updatedAt, at(30));
  const reset = (actor, expectedUpdatedAt = locked.updatedAt) => o.api(actor, 'POST', route + 'pickup-pin/reset',
    { reason: 'Client verified', expectedUpdatedAt });
  check(await reset('client'), 403);
  check(await reset('supplier'), 403);
  assert.equal(check(await reset('ops', at(29)), 409).error, 'express_pickup_pin_changed');
  assert.equal((await read('admin')).expressOrder.pickupPinLocked, true);

  const agents = ['ops', 'admin'];
  const replies = await Promise.all(agents.map(actor => reset(actor)));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  const success = replies.findIndex(r => r.status === 200);
  const result = replies[success].body;
  assert.deepEqual([result.orderId, result.state, result.expressOrder.pickupPinIssued, result.expressOrder.pickupPinLocked],
    [o.orderId, 'ready_for_dispatch', true, false]);
  assert.equal(result.expressOrder.pickupPin, undefined);
  assert.equal(replies[1 - success].body.error, 'express_pickup_pin_changed');
  const fresh = (await read('client')).expressOrder.pickupPin;
  assert.match(fresh, /^\d{6}$/);
  assert.equal(check(await reset('ops'), 409).error, 'express_pickup_pin_changed');
  const { store, order, counter } = await o.state();
  assert.equal(order.updatedAt, locked.updatedAt);
  assert.equal(order.expressOrder.pickupPin.code, fresh);
  assert.equal(order.expressOrder.pickupPin.totalFailedAttempts, 0);
  assert.equal(counter.length, 0);
  const audits = store.auditLog.filter(row => row.orderId === o.orderId && row.action === 'express.pickup_pin_reset');
  assert.deepEqual(audits.map(row => row.actorId), [agents[success]]);
  const notices = store.notifications.filter(row => row.orderId === o.orderId && row.type === 'order_pickup_pin_reset');
  assert.deepEqual(notices.map(row => row.userId), ['client']);
});
