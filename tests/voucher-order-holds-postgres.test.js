import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { issueVoucher, voucherSweepDue } from '../src/vouchers.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { id } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { AT, cartCaller, checkoutFixture, makeCart } from './helpers/promotion-checkout.mjs';

// A placed order keeps its voucher until its payment is decided or the order is cancelled
// (docs/VOUCHERS_API.md). A basket that is not an order yet keeps its 30 minutes.
const skip = !process.env.DATABASE_URL;
const tables = 'TRUNCATE users, platform_settings, voucher_campaigns, promotion_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE';
const MINUTE = 60, DAY = 86400;
const at = seconds => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const check = (response, status = 200) => { assert.equal(response.status, status, JSON.stringify(response.body)); return response.body; };

test.after(async () => {
  if (skip) return;
  const db = createDatabase(process.env);
  try { await resetDatabase(db, tables); } finally { await db.close(); }
});

/** A regular QR order (or a basket over two shops) placed at AT with a voucher and its receipt. */
async function place(t, { shops = 1, validityDays = 30 } = {}) {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, tables);
  const store = checkoutFixture();
  store.vouchers = []; store.voucherLedger = []; store.voucherCampaigns = [];
  store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'receipt')), fileId: 'receipt2', objectKey: 'private/receipt2' });
  const campaign = { id: 'HOLD', code: 'HOLD', name: 'Hold voucher', mode: 'assigned', status: 'active', valueMinor: 2500, totalLimit: 10,
    perAccountLimit: 1, endsAt: null, validityDays, createdAt: AT, updatedAt: AT };
  store.voucherCampaigns.push(campaign);
  const voucherId = issueVoucher(store, campaign, 'client', { id, at: AT }).voucher.id;
  await db.transaction(() => saveStore(db, store));
  const { call, path } = await makeCart(store, Array(shops).fill(7));
  const { cart } = check(await call('GET', path));
  assert.equal(cart.clientQuote.voucherDiscountMinor, 2500);
  const placed = check(await call('POST', `${path}/checkout`, { payment: { method: 'qr_manual', reference: 'HOLD-1', proofFileId: 'receipt' } }), 201);
  // The client's next basket, still open.
  const second = await makeCart(store, [7]);
  await db.transaction(() => saveStore(db, store));
  const orderIds = store.orders.filter(row => row.id !== 'order').map(row => row.id);
  assert.equal(orderIds.length, shops);
  const read = async () => {
    const now = await loadStore(db);
    return { store: now, orders: orderIds.map(key => now.orders.find(row => row.id === key)), voucher: now.vouchers.find(row => row.id === voucherId),
      hold: now.voucherReservations.find(row => row.data.orderIds?.includes(orderIds[0])), holds: now.voucherReservations,
      redemptions: now.voucherRedemptions.map(row => [row.status, row.amountMinor, row.data.orderIds]),
      ledger: now.voucherLedger.filter(row => row.voucherId === voucherId).map(row => row.kind) };
  };
  const edit = change => db.transaction(async () => { const now = await loadStore(db); change(now); await saveStore(db, now); });
  const basketId = placed.basket?.id;
  const desk = basketId ? `/baskets/${basketId}/payment` : `/orders/${orderIds[0]}/payments/initial`;
  return { db, orderIds, orderId: orderIds[0], voucherId, second: second.path, read, edit, desk,
    // The state an order was left in before this rule: the hold ended by time, the order kept its terms.
    stick: () => edit(now => {
      const hold = now.voucherReservations.find(row => row.data.orderIds?.includes(orderIds[0]));
      hold.status = 'released'; hold.data.releasedAt = at(31 * MINUTE);
    }) };
}
/** The API on a frozen clock. `sweep` runs the real lifecycle timer and waits for it to act on an open basket hold. */
async function apiAt(t, o, seconds, { sweep = false } = {}) {
  const api = await apiForTest(t, { ...domainClockEnv(at(seconds)), ...(sweep ? { GRIDGO_LIFECYCLE_INTERVAL_MS: '1000' } : {}) });
  if (sweep) {
    // An unrelated client's overdue basket hold shows that the sweep has really run.
    await o.edit(now => {
      const campaign = { ...structuredClone(now.voucherCampaigns[0]), id: 'MARKER', code: 'MARKER', status: 'active' };
      now.voucherCampaigns.push(campaign);
      const other = issueVoucher(now, campaign, 'other', { id, at: AT }).voucher;
      now.carts.push({ ...structuredClone(now.carts.find(row => row.state === 'draft')), id: 'cart_marker', clientId: 'other' });
      now.voucherReservations.push({ id: 'vres_marker', voucherId: other.id, clientId: 'other', cartId: 'cart_marker', status: 'reserved', createdAt: AT, expiresAt: at(30 * MINUTE), data: { orderIds: [], amountMinor: 0 } });
    });
    let swept = false;
    for (let n = 0; n < 200 && !swept; n++) {
      swept = (await o.db.query("SELECT status FROM voucher_reservations WHERE id='vres_marker'")).rows[0].status === 'released';
      if (!swept) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(swept, 'the lifecycle sweep released the overdue basket hold');
  }
  return api;
}
function assertUsedOnce(s, orderIds) {
  assert.equal(s.voucher.status, 'used');
  assert.deepEqual(s.redemptions, [['consumed', 2500, orderIds]]);
  assert.equal(s.ledger.filter(kind => kind === 'redeemed').length, 1);
  assert.equal(s.hold.status, 'consumed');
  for (const order of s.orders) assert.deepEqual([order.payments.initial.status, order.state], ['confirmed', 'needs_qa']);
}
const wallet = async (api, voucherId) => check(await api('client', 'GET', '/me/vouchers?tab=all')).vouchers.find(row => row.id === voucherId);
const quoted = async (api, path) => check(await api('client', 'GET', path)).cart.clientQuote.voucherDiscountMinor;

for (const [name, seconds] of [['31 minutes', 31 * MINUTE], ['a day', DAY]]) {
  test(`a placed order is confirmed after ${name}, with the lifecycle sweep in between`, { skip }, async t => {
    const o = await place(t), before = await o.read();
    const api = await apiAt(t, o, seconds, { sweep: true });
    let s = await o.read();
    assert.deepEqual([s.hold.status, s.hold.expiresAt, s.ledger], ['reserved', at(30 * MINUTE), ['issued', 'reserved']]);
    check(await api('ops', 'POST', `${o.desk}/confirm`, {}));
    s = await o.read();
    assertUsedOnce(s, o.orderIds);
    assert.equal(s.orders[0].totalMinor, before.orders[0].totalMinor);
    assert.equal(check(await api('ops', 'POST', `${o.desk}/confirm`, {}), 409).error, 'payment_not_pending');
    assertUsedOnce(await o.read(), o.orderIds);
  });
}

test('two confirmations at the same moment use the voucher once', { skip }, async t => {
  const o = await place(t), api = await apiAt(t, o, DAY);
  const both = await Promise.all([1, 2].map(() => api('ops', 'POST', `${o.desk}/confirm`, {})));
  assert.deepEqual(both.map(row => row.status).sort(), [200, 409]);
  assertUsedOnce(await o.read(), o.orderIds);
});

test('a basket over two shops is confirmed late at its one payment boundary', { skip }, async t => {
  const o = await place(t, { shops: 2 }), api = await apiAt(t, o, DAY, { sweep: true });
  assert.equal(check(await api('ops', 'POST', `/orders/${o.orderId}/payments/initial/confirm`, {}), 409).error, 'basket_payment_required');
  check(await api('ops', 'POST', `${o.desk}/confirm`, {}));
  assertUsedOnce(await o.read(), o.orderIds);
});

test('the voucher expiring, and its campaign ending, after the order was placed do not stop the confirmation', { skip }, async t => {
  const o = await place(t, { validityDays: 1 });
  await o.edit(now => { now.voucherCampaigns[0].status = 'ended'; });
  const api = await apiAt(t, o, 2 * DAY, { sweep: true });
  const shown = await wallet(api, o.voucherId);
  assert.deepEqual([shown.status, shown.redeemable], ['expired', false]);
  check(await api('ops', 'POST', `${o.desk}/confirm`, {}));
  assertUsedOnce(await o.read(), o.orderIds);
});

test('the next basket cannot see, apply or check out with a voucher a placed order holds', { skip }, async t => {
  const o = await place(t), api = await apiAt(t, o, DAY, { sweep: true });
  assert.equal(await quoted(api, o.second), 0);
  assert.equal(check(await api('client', 'POST', `${o.second}/voucher`, { voucherId: o.voucherId }), 409).error, 'voucher_unavailable');
  const shown = await wallet(api, o.voucherId);
  assert.deepEqual([shown.status, shown.redeemable], ['available', false]);
  // The recorded time stays a string for older apps; `orderPlaced` says it no longer ends the hold.
  assert.deepEqual(Object.keys(shown.reservation).sort(), ['cartId', 'expiresAt', 'id', 'orderPlaced']);
  assert.deepEqual([shown.reservation.expiresAt, shown.reservation.orderPlaced], [at(30 * MINUTE), true]);
  assert.equal(check(await api('admin', 'POST', `/admin/vouchers/${o.voucherId}/void`, { reason: 'Test' }), 409).error, 'voucher_payment_reconciliation_required');
  const s = await o.read();
  assert.equal(s.holds.filter(row => row.voucherId === o.voucherId).length, 1);
});

test('a held voucher sends no expiry reminder; it does once the order gives it back', { skip }, async t => {
  const o = await place(t, { validityDays: 3 });
  const reminders = s => s.store.notifications.filter(row => row.type.startsWith('voucher_expiry') && row.voucherId === o.voucherId).length;
  const api = await apiAt(t, o, 2 * DAY - 3600, { sweep: true });
  assert.equal(reminders(await o.read()), 0);
  check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
  check(await api('ops', 'POST', `/orders/${o.orderId}/transition`, { state: 'cancelled', reason: 'Never paid' }));
  for (let n = 0; n < 100 && !reminders(await o.read()); n++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(reminders(await o.read()), 1);
});

test('a rejected receipt keeps the hold; a new receipt on the same order is confirmed a day later', { skip }, async t => {
  const o = await place(t), first = await apiAt(t, o, DAY);
  check(await first('ops', 'POST', `${o.desk}/reject`, { reason: 'Unreadable receipt' }));
  assert.equal((await o.read()).hold.status, 'reserved');
  const later = await apiAt(t, o, 2 * DAY, { sweep: true });
  assert.equal(await quoted(later, o.second), 0);
  check(await later('client', 'POST', `${o.desk}/submit`, { method: 'qr_manual', reference: 'HOLD-2', proofFileId: 'receipt2' }));
  check(await later('ops', 'POST', `${o.desk}/confirm`, {}));
  assertUsedOnce(await o.read(), o.orderIds);
});

test('an order whose receipt was rejected and never replaced keeps the voucher until staff cancel it, then the next basket can use it', { skip }, async t => {
  const o = await place(t), api = await apiAt(t, o, 5 * DAY, { sweep: true });
  check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
  assert.equal((await o.read()).orders[0].state, 'awaiting_initial_payment');
  assert.equal(await quoted(api, o.second), 0);
  check(await api('ops', 'POST', `/orders/${o.orderId}/transition`, { state: 'cancelled', reason: 'Never paid' }));
  const s = await o.read();
  assert.deepEqual([s.hold.status, s.voucher.status, s.redemptions], ['released', 'available', []]);
  assert.equal(await quoted(api, o.second), 2500);
  check(await api('client', 'POST', `${o.second}/voucher`, { voucherId: o.voucherId }));
});

test('the client ending an unpaid order forfeits its voucher, also after 30 minutes', { skip }, async t => {
  const o = await place(t), api = await apiAt(t, o, DAY, { sweep: true });
  check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
  check(await api('ops', 'POST', `/orders/${o.orderId}/shop-recovery/start`, { cause: 'client', reason: 'The client asked to stop' }));
  check(await api('client', 'POST', `/orders/${o.orderId}/shop-recovery/refund`, { recoveryId: (await o.read()).orders[0].shopRecovery.id }));
  const s = await o.read();
  assert.deepEqual([s.orders[0].state, s.orders[0].cancelledBy], ['cancelled', 'client']);
  assert.deepEqual([s.hold.status, s.voucher.status, s.redemptions], ['released', 'used', []]);
  assert.ok(s.ledger.includes('client_fault'));
});

/** Operations rejects the receipt, opens a recovery with this cause, and the client chooses the refund. */
async function endByRecovery(api, o, cause, orderId = o.orderId) {
  if ((await o.read()).orders[0].payments.initial.status === 'pending_confirmation') check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
  check(await api('ops', 'POST', `/orders/${orderId}/shop-recovery/start`, { cause, reason: 'Stopped' }));
  const { shopRecovery } = (await o.read()).orders.find(row => row.id === orderId);
  check(await api('client', 'POST', `/orders/${orderId}/shop-recovery/refund`, { recoveryId: shopRecovery.id }));
}
const faults = s => s.ledger.filter(kind => kind === 'client_fault').length;

test('the client ending a stuck unpaid order forfeits its free voucher once', { skip }, async t => {
  const o = await place(t); await o.stick();
  const api = await apiAt(t, o, DAY);
  assert.equal(await quoted(api, o.second), 2500);
  await endByRecovery(api, o, 'client');
  let s = await o.read();
  assert.deepEqual([s.orders[0].state, s.orders[0].cancelledBy, s.voucher.status, s.redemptions, faults(s)], ['cancelled', 'client', 'used', [], 1]);
  assert.equal(await quoted(api, o.second), 0);
  // A later full save adds nothing.
  check(await api('admin', 'POST', '/admin/voucher-campaigns', { name: 'Later', mode: 'assigned', valueMinor: 100, totalLimit: 1, validityDays: 7 }), 201);
  s = await o.read();
  assert.deepEqual([s.voucher.status, faults(s)], ['used', 1]);
});

for (const how of ['gridgo', 'staff', 'staff who is the client']) test(`a stuck order leaves its voucher free when ended by: ${how}`, { skip }, async t => {
  const o = await place(t); await o.stick();
  const self = how === 'staff who is the client';
  if (self) await o.edit(now => now.userRoleMemberships.push({ userId: 'client', role: 'ops_admin', createdAt: AT }));
  const api = await apiAt(t, o, DAY);
  if (how === 'gridgo') await endByRecovery(api, o, 'gridgo');
  else {
    check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
    check(await api(self ? 'client' : 'ops', 'POST', `/orders/${o.orderId}/transition`, { state: 'cancelled', reason: 'Stopped' }, self ? { headers: { 'X-GRIDGO-Role': 'ops_admin' } } : {}));
  }
  const s = await o.read();
  assert.deepEqual([s.orders[0].state, s.voucher.status, faults(s)], ['cancelled', 'available', 0], how);
  if (how !== 'staff') assert.equal(s.orders[0].cancelledBy, 'client');
});

for (const now of ['basket', 'order', 'used', 'expired']) test(`the client ending a stuck order changes nothing on a voucher now: ${now}`, { skip }, async t => {
  const o = await place(t, { validityDays: now === 'expired' ? 1 : 30 }); await o.stick();
  const api = await apiAt(t, o, now === 'expired' ? 2 * DAY : DAY);
  if (now === 'basket') check(await api('client', 'POST', `${o.second}/voucher`, { voucherId: o.voucherId }));
  if (['order', 'used'].includes(now)) {
    const next = check(await api('client', 'POST', `${o.second}/checkout`, { payment: { method: 'qr_manual', reference: 'HOLD-NEXT', proofFileId: 'receipt2' } }), 201).order.id;
    if (now === 'used') check(await api('ops', 'POST', `/orders/${next}/payments/initial/confirm`, {}));
  }
  const before = await o.read();
  await endByRecovery(api, o, 'client');
  const s = await o.read();
  assert.equal(s.orders[0].state, 'cancelled');
  assert.deepEqual([s.voucher, s.holds, s.redemptions, s.ledger], [before.voucher, before.holds, before.redemptions, before.ledger], now);
});

for (const staffFirst of [false, true]) test(`the client ending one order of a basket ${staffFirst ? 'keeps a voucher staff already gave back' : 'forfeits the free voucher of a stuck one'}`, { skip }, async t => {
  const o = await place(t, { shops: 2 });
  if (!staffFirst) await o.stick();
  const api = await apiAt(t, o, DAY);
  check(await api('ops', 'POST', `${o.desk}/reject`, { reason: 'No transfer arrived' }));
  if (staffFirst) check(await api('ops', 'POST', `/orders/${o.orderIds[1]}/transition`, { state: 'cancelled', reason: 'Stopped' }));
  await endByRecovery(api, o, 'client');
  const s = await o.read();
  assert.deepEqual([s.voucher.status, faults(s)], staffFirst ? ['available', 0] : ['used', 1]);
});

test('a basket hold with no order still ends after 30 minutes', { skip }, async t => {
  const o = await place(t);
  // Free the voucher, then hold it for the open basket only.
  await o.edit(now => { const order = now.orders.find(row => row.id === o.orderId);
    Object.assign(order, { state: 'cancelled', cancelledAt: AT, cancelledBy: 'ops', cancellationReason: 'Test' });
    now.voucherReservations.find(row => row.data.orderIds.includes(o.orderId)).status = 'released'; });
  const early = await apiAt(t, o, 0);
  check(await early('client', 'POST', `${o.second}/voucher`, { voucherId: o.voucherId }));
  const shown = await wallet(early, o.voucherId);
  assert.deepEqual(Object.keys(shown.reservation).sort(), ['cartId', 'expiresAt', 'id']);
  assert.equal(shown.reservation.expiresAt, at(30 * MINUTE));
  const late = await apiAt(t, o, 31 * MINUTE, { sweep: true });
  assert.equal((await wallet(late, o.voucherId)).reservation, null);
});

for (const [shops, seconds] of [[1, DAY], [2, 3 * DAY]]) test(`a stuck checkout of ${shops} is confirmed with its own unused voucher, once${shops > 1 ? ', even after the voucher expired' : ''}`, { skip }, async t => {
  const o = await place(t, { shops, validityDays: 2 }); await o.stick();
  const total = (await o.read()).orders.map(row => row.totalMinor), api = await apiAt(t, o, seconds, { sweep: true });
  assert.equal((await o.read()).hold.status, 'released', 'nothing changes the order by itself');
  const both = await Promise.all([1, 2].map(() => api('ops', 'POST', `${o.desk}/confirm`, {})));
  assert.deepEqual(both.map(row => row.status).sort(), [200, 409]);
  const s = await o.read();
  assertUsedOnce(s, o.orderIds);
  assert.deepEqual(s.orders.map(row => row.totalMinor), total);
  assert.equal(await quoted(api, o.second), 0);
});

test('a stuck order takes its voucher back from a basket whose 30 minutes have passed', { skip }, async t => {
  const o = await place(t); await o.stick();
  const early = await apiAt(t, o, 40 * MINUTE);
  check(await early('client', 'POST', `${o.second}/voucher`, { voucherId: o.voucherId }));
  const refused = check(await early('ops', 'POST', `${o.desk}/confirm`, {}), 409);
  assert.equal(refused.error, 'voucher_expired_or_unavailable');
  assert.match(refused.message, /another basket/);
  const late = await apiAt(t, o, 71 * MINUTE);
  check(await late('ops', 'POST', `${o.desk}/confirm`, {}));
  const s = await o.read();
  assertUsedOnce(s, o.orderIds);
  assert.equal(s.holds.filter(row => row.status === 'reserved').length, 0);
});

test('a stuck order is refused with the reason when its voucher went elsewhere, and nothing changes', { skip }, async t => {
  const o = await place(t); await o.stick();
  const api = await apiAt(t, o, DAY);
  const refuse = async reason => {
    const before = await o.read(), body = check(await api('ops', 'POST', `${o.desk}/confirm`, {}), 409), after = await o.read();
    assert.equal(body.error, 'voucher_expired_or_unavailable');
    assert.match(body.message, reason);
    assert.deepEqual([after.orders, after.voucher, after.holds, after.redemptions, after.ledger], [before.orders, before.voucher, before.holds, before.redemptions, before.ledger]);
    assert.equal(after.orders[0].payments.initial.status, 'pending_confirmation');
  };
  // Voided while it was free.
  check(await api('admin', 'POST', `/admin/vouchers/${o.voucherId}/void`, { reason: 'Test' }));
  await refuse(/withdrawn/);
  check(await api('admin', 'POST', `/admin/vouchers/${o.voucherId}/reissue`, { reason: 'Test' }));
  // Taken by the client's next order.
  const { cart } = check(await api('client', 'GET', o.second));
  assert.equal(cart.clientQuote.voucherDiscountMinor, 2500);
  const next = check(await api('client', 'POST', `${o.second}/checkout`, { payment: { method: 'qr_manual', reference: 'HOLD-NEXT', proofFileId: 'receipt2' } }), 201).order.id;
  await refuse(/another order/);
  // Used by it.
  check(await api('ops', 'POST', `/orders/${next}/payments/initial/confirm`, {}));
  await refuse(/already used/);
  assert.equal((await o.read()).redemptions.length, 1);
});

test('a stuck basket with a cancelled group is not confirmed for the voucher of both', { skip }, async t => {
  const o = await place(t, { shops: 2 }); await o.stick();
  await o.edit(now => Object.assign(now.orders.find(row => row.id === o.orderIds[1]), { state: 'cancelled', cancelledAt: at(DAY), cancelledBy: 'ops', cancellationReason: 'Test' }));
  const api = await apiAt(t, o, DAY);
  assert.equal(check(await api('ops', 'POST', `${o.desk}/confirm`, {}), 409).error, 'voucher_cancelled_checkout');
  assert.deepEqual((await o.read()).redemptions, []);
});

test('an idle lifecycle tick does not take the domain lock for a held voucher', { skip }, async t => {
  const o = await place(t, { validityDays: 3 });
  for (const seconds of [31 * MINUTE, DAY + 3600, 2 * DAY + 3600]) assert.equal(await voucherSweepDue(o.db, at(seconds)), false);
  await o.stick();
  assert.equal(await voucherSweepDue(o.db, at(DAY + 3600)), true);
});
