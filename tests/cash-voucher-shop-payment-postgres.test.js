import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { saveStore, loadStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { checkoutFixture, AT } from './helpers/promotion-checkout.mjs';
import { parityApiForTest } from './fixtures/read-parity.js';
import { PICKUP_CHECK_CODES } from '../src/operational-model.js';
import { postCash } from '../src/cash-ledger.js';

// A cash delivery whose client holds a PHP 2.00 whole-order voucher: the voucher
// funds part of GRIDGO's fee, so the rider still advances the shop's full PHP 10.00
// from their own cash before pickup and collects PHP 101.50 at the door.
const skip = !process.env.DATABASE_URL;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const refused = (r, code, status = 409) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.error, code); };

async function setup(t) {
  const db = createDatabase(process.env); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories RESTART IDENTITY CASCADE');
  const store = checkoutFixture({ amount: 200 });
  assert.equal(store.vouchers.length, 1);
  assert.equal(store.voucherCampaigns.find(c => c.id === store.vouchers[0].campaignId).coversOrderTotal, true);
  store.approvalCases.push({ id: 'case_rider', userId: 'rider', kind: 'rider', status: 'approved', version: 1, applicationRevision: 1, createdAt: AT, updatedAt: AT });
  for (const [fileId, purpose, ownerId] of [
    ['finished', 'finished_product_photo', 'supplier'], ['start', 'production_photo', 'supplier'], ['packed', 'packing_photo', 'rider'],
    ['shop-sign', 'handoff_signature', 'rider'], ['drop', 'delivery_photo', 'rider'], ['client-sign', 'acknowledgement_signature', 'rider'],
    ['cash-shop', 'cash_shop_receipt', 'rider'], ['cash-shop-2', 'cash_shop_receipt', 'rider'], ['extra-proof', 'payment_proof', 'client'],
  ]) store.files.push({ fileId, purpose, ownerId, state: 'ready', objectKey: `private/${fileId}`, originalFilename: `${fileId}.png`,
    declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT, references: [] });
  await db.transaction(() => saveStore(db, store));
  return { db, api: await parityApiForTest(t, false, Date.parse(AT)) };
}
async function cashVersion(api, actor, orderId) { return ok(await api(actor, 'GET', `/orders/${orderId}/cash`)).cash.version; }
const shopPayment = async (api, orderId, receiptFileId, opts) => api('rider', 'POST', `/dispatch/${orderId}/cash/shop-payment`,
  { expectedVersion: await cashVersion(api, 'rider', orderId), amountMinor: 1000, receiptFileId }, opts);
const journals = async (db, orderId) => Object.fromEntries((await db.query(
  'SELECT kind, count(*)::int AS n FROM cash_journals WHERE order_id=$1 GROUP BY kind ORDER BY kind', [orderId])).rows.map(r => [r.kind, r.n]));

for (const extra of [false, true]) {
  test(`cash delivery with a whole-order voucher${extra ? ' and an approved online extra' : ''}: the rider records the exact shop cash once and the order settles`, { skip }, async t => {
    const { db, api } = await setup(t);
    const transition = (actor, state, body = {}) => api(actor, 'POST', `/orders/${orderId}/transition`, { state, ...body });
    const attach = (actor, fileId) => api(actor, 'POST', `/files/${fileId}/attach`, { orderId });

    const settings = ok(await api('admin', 'GET', '/settings'));
    ok(await api('admin', 'PATCH', '/settings', { expectedVersion: settings.version, reason: 'Cash voucher test', cash: { enabled: true } }));
    const cartId = ok(await api('client', 'POST', '/me/carts', { fulfillmentMode: 'delivery', defaultDropoff: { lat: 7.07, lng: 125.61, label: 'Client' } }), 201).cart.id;
    ok(await api('client', 'POST', `/me/carts/${cartId}/lines`, { catalogItemId: 'item_supplier', quantity: 1, optionIds: [], artworkFileId: 'artwork', deadline: '2026-10-30T10:00:00.000Z' }), 201);
    const placed = ok(await api('client', 'POST', `/me/carts/${cartId}/checkout`, { payment: { method: 'cash' } }), 201).order;
    const orderId = placed.id;
    assert.deepEqual([placed.totalMinor, placed.voucherDiscountMinor], [10150, 200]);

    ok(await transition('ops', 'supplier_assigned', { qaChecklist: { artwork: true, spec: true, quantity: true, address: true } }));
    ok(await transition('supplier', 'payment_authorized'));
    ok(await transition('supplier', 'production'));
    if (extra) {
      const lineItemId = (await loadStore(db)).orderLineItems.find(l => l.orderId === orderId).id;
      const base = `/orders/${orderId}/change-requests`;
      const { changeRequest } = ok(await api('supplier', 'POST', base, { lineItemId, reason: 'Lamination', proposedSpec: 'Laminate', extraPrincipalMinor: 5000 }), 201);
      const path = `${base}/${changeRequest.id}`;
      ok(await api('client', 'POST', `${path}/answer`, { expectedVersion: 1, answer: 'accept' }));
      ok(await api('client', 'POST', `${path}/payment`, { expectedVersion: 2, proofFileId: 'extra-proof', reference: 'EXTRA-LAMINATION' }));
      const total = ok(await api('ops', 'GET', path)).changeRequest.totalMinor;
      ok(await api('ops', 'POST', `${path}/payment/confirm`, { expectedVersion: 3, amountMinor: total, reason: 'Received' }));
    }
    ok(await attach('supplier', 'start')); ok(await attach('supplier', 'finished'));
    ok(await api('supplier', 'POST', `/orders/${orderId}/production-finished`, {}));
    ok(await api('ops', 'POST', `/orders/${orderId}/production-review`, { decision: 'approved' }));
    ok(await transition('supplier', 'ready_for_dispatch'));

    const funding = ok(await api('rider', 'POST', '/me/rider-wallet/topups', { amountMinor: 20000, reference: 'VOUCHER-CASH-FUND' }), 201);
    ok(await api('ops', 'POST', `/ops/cash/topups/${funding.topup.id}/confirm`, { reason: 'Bank verified' }));
    const offer = ok(await api('rider', 'GET', '/dispatch/offers')).offers.find(o => o.id === orderId);
    assert.deepEqual(offer.cashAmounts, { shopMinor: 1000, collectMinor: 10150, gridgoMinor: 2230, riderMinor: 7120, voucherMinor: 200 });
    ok(await api('rider', 'POST', `/dispatch/${orderId}/accept`, { offerId: offer.dispatchOffer.id, shopCashConfirmed: true }));

    // Only the exact amount is accepted, and a refused attempt moves nothing.
    refused(await api('rider', 'POST', `/dispatch/${orderId}/cash/shop-payment`,
      { expectedVersion: await cashVersion(api, 'rider', orderId), amountMinor: 999, receiptFileId: 'cash-shop' }), 'cash_exact_shop_payment_required', 400);
    const payBody = { expectedVersion: await cashVersion(api, 'rider', orderId), amountMinor: 1000, receiptFileId: 'cash-shop' };
    const paid = await api('rider', 'POST', `/dispatch/${orderId}/cash/shop-payment`, payBody, { key: 'shop-cash-once' });
    ok(paid);
    // A retried request returns its committed answer without moving money again.
    assert.deepEqual(await api('rider', 'POST', `/dispatch/${orderId}/cash/shop-payment`, payBody, { key: 'shop-cash-once' }), paid);
    // A second, different shop payment is refused and never posts a second advance.
    refused(await shopPayment(api, orderId, 'cash-shop-2', { key: 'shop-cash-twice' }), 'cash_shop_payment_not_available');
    let saved = (await loadStore(db)).orders.find(o => o.id === orderId);
    assert.deepEqual(saved.payoutMilestones.map(s => [s.code, s.status, s.amountMinor, s.cashPaid]), [['cash_shop', 'released', 1000, true]]);
    assert.equal(saved.payments.initial.status, 'not_submitted');
    assert.equal((await journals(db, orderId)).shop_paid, 1);
    assert.deepEqual((await db.query(`SELECT e.account_id, e.amount_minor::int AS amount FROM cash_entries e JOIN cash_journals j ON j.id=e.journal_id
      WHERE j.order_id=$1 AND j.kind='shop_paid' ORDER BY e.position`, [orderId])).rows, [{ account_id: 'rider_cash:rider', amount: -1000 }, { account_id: 'shop_cash:supplier', amount: 1000 }]);
    // Ordinary release paths still cannot release or double-release the cash stage.
    assert.equal((await api('ops', 'POST', `/orders/${orderId}/milestones/cash_shop/release`, {})).body.error, 'cash_route_required');

    for (const milestone of ['heading_to_shop', 'at_shop']) ok(await api('rider', 'POST', `/dispatch/${orderId}/milestones`, { milestone }));
    const item = ok(await api('rider', 'GET', `/orders/${orderId}`)).order.pickupCountItems[0];
    ok(await api('rider', 'POST', `/dispatch/${orderId}/pickup-checklist`, { checks: PICKUP_CHECK_CODES.map(code => ({ code, passed: true })), counts: [{ lineItemId: item.lineItemId, countedQuantity: 1 }] }));
    ok(await attach('rider', 'packed')); ok(await attach('rider', 'shop-sign'));
    assert.equal(ok(await api('rider', 'POST', `/dispatch/${orderId}/pickup-confirm`, { signature: { fileId: 'shop-sign', signerName: 'Shop Person' } })).order.state, 'picked_up');
    refused(await shopPayment(api, orderId, 'cash-shop-2'), 'cash_shop_payment_not_available');
    assert.equal(ok(await transition('rider', 'out_for_delivery')).order.state, 'out_for_delivery');
    ok(await api('rider', 'POST', `/dispatch/${orderId}/milestones`, { milestone: 'arrived' }));

    ok(await attach('rider', 'drop'));
    const collectBody = async amountReceivedMinor => ({ expectedVersion: await cashVersion(api, 'rider', orderId), cashReceived: true, amountReceivedMinor, evidenceFileId: 'drop' });
    assert.equal((await api('rider', 'POST', `/dispatch/${orderId}/cash/collect`, await collectBody(10350))).status, 400, 'the voucher is not collected in cash');
    const collected = ok(await api('rider', 'POST', `/dispatch/${orderId}/cash/collect`, await collectBody(10150)));
    assert.equal(collected.receipt.payments[0].type, 'cash');
    assert.equal((await api('rider', 'POST', `/dispatch/${orderId}/cash/collect`, await collectBody(10150))).status >= 400, true, 'cash is collected once');
    refused(await shopPayment(api, orderId, 'cash-shop-2'), 'cash_shop_payment_not_available');
    ok(await attach('rider', 'client-sign'));
    const delivery = { evidenceType: 'photo', evidenceFileId: 'drop', receiptMode: 'digital', acknowledgementSignature: { fileId: 'client-sign', signerName: 'Client', arNumber: collected.receipt.arNumber } };
    assert.equal(ok(await api('rider', 'POST', `/dispatch/${orderId}/delivery`, delivery, { key: 'voucher-cash-delivery' })).order.state, 'issue_window_open');
    assert.equal(ok(await api('client', 'POST', `/orders/${orderId}/confirm`, {})).order.state, 'completed');
    assert.equal(ok(await transition('ops', 'payout_released')).order.state, 'payout_released');

    saved = (await loadStore(db)).orders.find(o => o.id === orderId);
    assert.equal(saved.payments.initial.status, 'confirmed');
    assert.deepEqual(saved.payoutMilestones.map(s => [s.code, s.status, s.amountMinor]), [['cash_shop', 'released', 1000]]);
    assert.deepEqual(await journals(db, orderId), { cash_collected: 1, gridgo_share_debited: 1, shop_paid: 1, voucher_funded: 1, wallet_reserved: 1 });
    // PHP 200.00 funded - PHP 22.30 GRIDGO share + PHP 2.00 the voucher pays GRIDGO back for.
    const wallet = ok(await api('rider', 'GET', '/me/rider-wallet')).wallet;
    assert.deepEqual([wallet.balanceMinor, wallet.reservedMinor], [17970, 0]);
    assert.equal(ok(await api('ops', 'GET', `/ops/cash/reconciliation?orderId=${orderId}`)).ok, true);
    assert.equal(ok(await api('ops', 'GET', '/ops/cash/reconciliation')).ok, true);
    if (extra) {
      const store = await loadStore(db);
      assert.deepEqual(store.orderChangePayments.filter(p => p.orderId === orderId).map(p => p.principalMinor), [5000]);
      // The shop already holds its PHP 10.00 cash share; GRIDGO owes it only the online extra.
      assert.equal((await db.query('SELECT COALESCE(sum(owed_delta_minor),0)::int AS n FROM shop_money_ledger WHERE order_id=$1', [orderId])).rows[0].n, 5000);
    }
  });
}

test('the database releases the cash stage of a whole-voucher cash order only against the full recorded shop advance', { skip }, async t => {
  const { db, api } = await setup(t);
  const settings = ok(await api('admin', 'GET', '/settings'));
  ok(await api('admin', 'PATCH', '/settings', { expectedVersion: settings.version, reason: 'Cash voucher test', cash: { enabled: true } }));
  const cartId = ok(await api('client', 'POST', '/me/carts', { fulfillmentMode: 'delivery', defaultDropoff: { lat: 7.07, lng: 125.61, label: 'Client' } }), 201).cart.id;
  ok(await api('client', 'POST', `/me/carts/${cartId}/lines`, { catalogItemId: 'item_supplier', quantity: 1, optionIds: [], artworkFileId: 'artwork', deadline: '2026-10-30T10:00:00.000Z' }), 201);
  const orderId = ok(await api('client', 'POST', `/me/carts/${cartId}/checkout`, { payment: { method: 'cash' } }), 201).order.id;
  const release = advanceMinor => db.transaction(async () => {
    if (advanceMinor) await postCash(db, { key: `shop_paid:${orderId}`, kind: 'shop_paid', orderId, riderId: 'rider', actorId: 'rider',
      entries: [['rider_cash:rider', -advanceMinor], ['shop_cash:supplier', advanceMinor]], evidence: { receiptFileId: 'cash-shop', amountMinor: advanceMinor } });
    await db.query("UPDATE payout_milestones SET status='released' WHERE order_id=$1 AND code='cash_shop'", [orderId]);
  });
  const stage = async () => (await db.query('SELECT status FROM payout_milestones WHERE order_id=$1', [orderId])).rows[0].status;
  // No advance, or one centavo short of the PHP 10.00 stage, still cannot release it.
  await assert.rejects(release(0), e => e.code === '23514');
  await assert.rejects(release(999), e => e.code === '23514' && e.message === 'released payout exceeds confirmed cash and GRIDGO funding');
  assert.equal(await stage(), 'pending_pof');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM cash_journals WHERE order_id=$1', [orderId])).rows[0].n, 0);
  await release(1000);
  assert.equal(await stage(), 'released');
});
