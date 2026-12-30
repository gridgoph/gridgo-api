import { resetDatabase } from './fixtures/reset-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { fixture, request, answer, call, id, PROPOSED } from './fixtures/reschedule.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { assertFrozenLayout, at } from './fixtures/paper-prices.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { expireRescheduleRequests } from '../src/order-reschedule.js';
import { assessProductionLapses } from '../src/production-penalties.js';

const DATABASE_URL = process.env.DATABASE_URL;
const setup = async (db, store = fixture()) => {
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await db.transaction(() => saveStore(db, store));
};
const mutate = (db, action) => db.transaction(async () => {
  const store = await loadStore(db);
  const result = await action(store);
  await saveStore(db, store);
  return result;
});

test('PostgreSQL persists requests, atomic outcomes, immutable original facts and renewed warnings', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await setup(db);
  await mutate(db, request);
  await mutate(db, store => answer(store, 'accept'));
  let store = await loadStore(db);
  assert.equal(store.orders[0].readyBy, PROPOSED);
  assert.equal(store.orders[0].rescheduleRequest.status, 'accepted');
  assert.equal(store.notifications.filter(row => row.type === 'order_reschedule_accepted').length, 4);
  assert.equal(store.auditLog.filter(row => row.action === 'order.reschedule_accepted').length, 1);
  await assert.rejects(db.query("UPDATE orders SET data=data-'rescheduleRequest' WHERE id='order'"), /must be preserved/);
  await assert.rejects(db.query("UPDATE orders SET data=jsonb_set(data,'{rescheduleRequest,status}','\"pending\"') WHERE id='order'"), /answer is final/);

  const late = fixture(); late.orders[0].readyBy = '2026-10-04T00:00:00.000Z';
  await setup(db, late);
  await mutate(db, store => assessProductionLapses(store, { at: '2026-10-05T00:00:00.000Z', createId: id }));
  await mutate(db, request); await mutate(db, store => answer(store, 'accept'));
  await mutate(db, store => assessProductionLapses(store, { at: '2026-10-12T01:00:00.000Z', createId: id }));
  store = await loadStore(db);
  assert.equal(store.productionLapses[0].tier, 'minor');
  assert.equal(store.orders[0].rescheduleRequest.priorLapse.tier, 'moderate');
});

test('PostgreSQL rematch preserves finalized lines, scopes jobs to replacement and serializes competing client choices', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await setup(db); await mutate(db, request); await mutate(db, store => answer(store, 'decline'));
  const before = await loadStore(db), requestId = before.orders[0].rescheduleRequest.id;
  const offerId = before.orders[0].rescheduleRequest.offer.id;
  const results = await Promise.allSettled([
    mutate(db, store => call(store, 'client', 'rematch', { requestId, offerId, action: 'accept' })),
    mutate(db, store => call(store, 'client', 'refund', { requestId })),
  ]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(results.find(row => row.status === 'rejected').reason.status, 409, 'the loser is refused, not failed by the database');
  const after = await loadStore(db);
  assert.deepEqual(after.orderLineItems, before.orderLineItems);
  if (after.orders[0].rescheduleRequest.resolution === 'rematched') {
    assert.equal(after.orders[0].supplierId, 'replacement');
    assert.equal(after.orderJobs[0].supplierId, 'replacement');
    assert.equal(after.refundRequests.length, 0);
  } else assert.equal(after.refundRequests.length, 1);
});

test('expiry persists once at the boundary and keeps the original deadline', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  await setup(db); await mutate(db, request);
  const expire = store => expireRescheduleRequests(store, { at: '2026-10-06T00:00:00.000Z', id });
  assert.equal(await mutate(db, expire), true);
  assert.equal(await mutate(db, expire), false);
  const store = await loadStore(db);
  assert.equal(store.orders[0].readyBy, '2026-10-10T00:00:00.000Z');
  assert.equal(store.notifications.filter(row => row.type === 'order_reschedule_expired').length, 4);
});

test('HTTP routes authenticate every actor, expose safe projections and block work and payout after decline', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  const store = fixture();
  store.orders[0].readyBy = '2099-01-01T00:00:00.000Z'; store.orders[0].promiseBy = '2099-01-01T01:00:00.000Z';
  await setup(db, store);
  const api = await apiForTest(t);
  const path = '/orders/order/reschedule-request';
  const body = { reason: 'Equipment repair', proposedReadyBy: '2099-01-02T00:00:00.000Z' };
  assert.equal((await api(null, 'POST', path, body)).status, 401);
  assert.equal((await api('other', 'GET', path)).status, 403);
  assert.equal((await api('client', 'GET', '/ops/reschedule-requests')).status, 403);
  const created = await api('supplier', 'POST', path, body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const requestId = created.body.request.id;
  assert.equal((await api('supplier', 'POST', path, body)).body.error, 'reschedule_already_requested');
  const read = await api('client', 'GET', path);
  assert.equal(read.body.request.proposedReadyBy, undefined);
  assert.equal(read.body.request.proposedPromiseBy, '2099-01-02T01:00:00.000Z');
  const declined = await api('client', 'POST', `${path}/answer`, { requestId, answer: 'decline' });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.request.resolution, 'rematch_offered');
  const work = await api('supplier', 'POST', '/orders/order/transition', { state: 'supplier_self_qc' });
  assert.equal(work.body.error, 'reschedule_fulfillment_stopped');
  const queue = await api('ops', 'GET', '/ops/reschedule-requests');
  assert.equal(queue.body.requests[0].id, requestId);
  const refund = await api('client', 'POST', `${path}/refund`, { requestId });
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(refund.body.request.resolution, 'refund_requested');
});

test('HTTP replacement acceptance moves the order and its job to the new shop, which can accept it', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  const store = fixture();
  store.orders[0].readyBy = '2099-01-01T00:00:00.000Z'; store.orders[0].promiseBy = '2099-01-01T01:00:00.000Z';
  await setup(db, store);
  const api = await apiForTest(t);
  const path = '/orders/order/reschedule-request';
  const created = await api('supplier', 'POST', path, { reason: 'Equipment repair', proposedReadyBy: '2099-01-02T00:00:00.000Z' });
  const requestId = created.body.request.id;
  const declined = await api('client', 'POST', `${path}/answer`, { requestId, answer: 'decline' });
  assert.equal(declined.body.request.resolution, 'rematch_offered', JSON.stringify(declined.body));
  const before = await loadStore(db);
  const body = { requestId, action: 'accept', offerId: declined.body.request.rematch.id };
  const replies = await Promise.all([1, 2].map(() => api('client', 'POST', `${path}/rematch`, body)));
  assert.deepEqual(replies.map(row => row.status).sort(), [200, 409], JSON.stringify(replies.map(row => row.body)));
  assert.equal(replies.find(row => row.status === 200).body.request.resolution, 'rematched');
  assert.equal(replies.find(row => row.status === 409).body.error, 'reschedule_rematch_unavailable');
  assert.equal((await api('client', 'POST', `${path}/rematch`, body)).body.error, 'reschedule_rematch_unavailable');

  const moved = await loadStore(db), order = moved.orders[0], old = before.orders[0];
  assert.equal(order.state, 'supplier_assigned');
  assert.equal(order.supplierId, 'replacement');
  assert.equal(moved.orderJobs.length, 1);
  assert.equal(moved.orderJobs[0].supplierId, 'replacement');
  assert.equal(moved.orderJobs[0].state, 'approved_for_production');
  assert.equal(moved.orderJobs[0].riderId ?? null, null);
  assert.equal(order.promiseBy, old.promiseBy);
  for (const key of ['totalMinor', 'supplierSubtotalMinor', 'serviceFeeMinor', 'deliveryFeeMinor', 'payments', 'paymentAllocations']) {
    assert.deepEqual(order[key], old[key], key);
  }
  const shares = rows => rows.map(({ code, sharePercent, amountMinor }) => ({ code, sharePercent, amountMinor }));
  assert.deepEqual(shares(order.payoutMilestones), shares(old.payoutMilestones));
  assert.ok(order.payoutMilestones.every(stage => stage.status === 'pending_pof'));
  assert.deepEqual(moved.orderLineItems, before.orderLineItems);
  assert.equal(order.timeline.length, old.timeline.length + 1);
  assert.equal(order.timeline.at(-1).state, 'supplier_assigned');
  assert.equal(moved.auditLog.filter(row => row.action === 'order.reschedule_rematched').length, 1);

  assert.equal((await api('supplier', 'GET', '/orders/order')).status, 403);
  const accepted = await api('replacement', 'POST', '/orders/order/transition', { state: 'payment_authorized' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.order.state, 'payment_authorized');
  const started = await api('replacement', 'POST', '/orders/order/transition', { state: 'production' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
});

test('declined reschedule can reach an approved full refund through the existing settlement ledger', { skip: !DATABASE_URL }, async t => {
  const { routeRefunds } = await import('../src/refunds.js');
  const { actors, audit, AT } = await import('./fixtures/reschedule.js');
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  const store = fixture();
  store.files.push({ fileId: 'refund_qr', ownerId: 'client', purpose: 'refund_qr', state: 'ready',
    objectKey: 'private/refund', originalFilename: 'qr.png', declaredContentType: 'image/png', detectedContentType: 'image/png',
    size: 100, createdAt: AT, references: [] });
  await setup(db, store); await mutate(db, request); await mutate(db, s => answer(s, 'decline'));
  await mutate(db, s => call(s, 'client', 'refund', { requestId: s.orders[0].rescheduleRequest.id,
    destination: { qrFileId: 'refund_qr', provider: 'other', accountName: 'Account holder', ownershipConfirmed: true } }));
  const refundCall = async (action, input) => mutate(db, async s => {
    const refund = s.refundRequests[0];
    return routeRefunds({ req: { method: 'POST', headers: { 'idempotency-key': id('key') } },
      url: new URL(`http://api.test/refund-requests/${refund.id}/${action}`), store: s, user: actors.ops,
      readBody: async () => ({ expectedVersion: refund.version, reason: 'Full cancellation agreed.', ...input }),
      now: () => AT, id, audit });
  });
  await refundCall('review', { destinationVerified: true });
  const result = await refundCall('settle', { workStopped: true, shopAgreement: 'No remaining shop entitlement.',
    deliveryEvidence: 'No delivery took place.', shopEntitlementMinor: 0, riderEntitlementMinor: 0, totalMinor: 12000 });
  assert.equal(result.body.refund.settlement.totalMinor, 12000);
  const persisted = await loadStore(db);
  assert.equal(persisted.refundSettlements[0].totalMinor, 12000);
  assert.equal(persisted.orders[0].state, 'cancelled');
  assert.equal(persisted.refundPayments.length, 0, 'approval never invents a client transfer');
});

test('applied penalty ledger remains immutable when request or consent is routed to Operations', { skip: !DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL }); t.after(() => db.close());
  for (const alreadyRequested of [false, true]) {
    const store = fixture(); store.orders[0].readyBy = '2026-10-03T00:00:00.000Z';
    // Exercise ordinary long-production penalties; same-day work is pilot-exempt.
    for (const line of store.orderLineItems) { line.turnaroundHoursSnapshot = 20; line.turnaroundMinutesSnapshot = 1200; }
    store.settings.productionPenalty.deductionsEnabled = true;
    await setup(db, store);
    if (alreadyRequested) await mutate(db, request);
    await mutate(db, s => assessProductionLapses(s, { at: '2026-10-05T00:00:00.000Z', createId: id }));
    await mutate(db, s => assessProductionLapses(s, { at: '2026-10-05T00:00:01.000Z', createId: id }));
    const before = await loadStore(db);
    assert.equal(before.productionLapses[0].deductionMinor, 3000);
    if (!alreadyRequested) await mutate(db, request);
    await mutate(db, s => answer(s, 'accept'));
    const after = await loadStore(db);
    assert.equal(after.orders[0].readyBy, '2026-10-03T00:00:00.000Z');
    assert.equal(after.orders[0].rescheduleRequest.status, 'operations_required');
    assert.equal(after.orders[0].rescheduleRequest.appliedDeductionMinor, 3000);
    assert.deepEqual(after.productionLapses, before.productionLapses);
    assert.deepEqual(after.orders[0].payoutMilestones, before.orders[0].payoutMilestones);
  }
});

for (const preview of [true, false]) {
  test('deadline rematch uses the selected Plans listing at consent and acceptance, preview=' + preview,
    { skip: !DATABASE_URL }, async t => {
      const db = createDatabase({ DATABASE_URL });
      t.after(() => db.close());
      const store = fixture();
      const order = store.orders[0], line = store.orderLineItems[0];
      const layout = 'actual_size_original_position';
      store.taxonomy = defaultTaxonomy();
      for (const service of store.supplierServices) service.categoryCode = 'specialized_prototyping';
      for (const item of store.catalogItems) {
        item.subcategoryCode = 'blueprint_cad_plotting';
        item.printLayouts = item.supplierId === 'supplier' ? [layout] : ['actual_size_centered'];
      }
      line.printLayout = { version: 1, code: layout };
      if (preview) order.catalogPaper = [{ productType: 'plans', paper: 'a1', trueScale: true, layout,
        sourceLineId: line.id, sourceCatalogItemId: line.sourceCatalogItemId, sourceSupplierId: 'supplier' }];
      // The cheaper, unrelated listing passes the broad shop-level check.
      const item = store.catalogItems.find(row => row.supplierId === 'replacement');
      store.catalogItems.push({ ...item, id: 'other_format', name: 'Different product', basePriceMinor: 900, printLayouts: [layout] });
      const file = store.files.find(row => row.fileId === 'photo_replacement');
      store.files.push({ ...file, fileId: 'other_photo', objectKey: 'private/other_photo' });
      store.catalogItemPhotos.push({ catalogItemId: 'other_format', fileId: 'other_photo', sortOrder: 0, createdAt: at });
      await setup(db, store);
      const api = await apiForTest(t, domainClockEnv(at));
      const path = '/orders/order/reschedule-request';
      const created = await api('supplier', 'POST', path, { reason: 'Equipment repair', proposedReadyBy: PROPOSED });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const requestId = created.body.request.id;
      const declined = await api('client', 'POST', path + '/answer', { requestId, answer: 'decline' });
      assert.equal(declined.status, 200, JSON.stringify(declined.body));
      const rematch = (action, offerId) => api('client', 'POST', path + '/rematch', { requestId, action, offerId });
      const change = code => db.query('UPDATE supplier_catalog_items SET print_layouts=$1 WHERE id=$2', [[code], item.id]);
      let offer = declined.body.request.rematch;
      if (preview) {
        assert.equal(declined.body.request.resolution, 'no_match');
        await change(layout);
        const refreshed = await rematch('refresh');
        assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
        offer = refreshed.body.request.rematch;
        await change('fit_to_paper');
        const stale = await rematch('accept', offer.id);
        assert.equal(stale.status, 409);
        assert.equal(stale.body.error, 'reschedule_offer_stale');
        assert.equal(stale.body.message, 'The replacement changed. Refresh before accepting.');
        assert.equal((await loadStore(db)).orders[0].supplierId, 'supplier');
        await change(layout);
      }
      const before = await loadStore(db);
      const consent = await rematch('accept', offer.id);
      assert.equal(consent.status, 200, JSON.stringify(consent.body));
      const moved = (await loadStore(db)).orders[0];
      assert.equal(moved.rescheduleRequest.resolution, 'rematched');
      assert.equal(moved.rescheduleRequest.offer.selections[0].catalogItemId, item.id);
      await change('actual_size_centered');
      const accept = () => api('replacement', 'POST', '/orders/order/transition', { state: 'payment_authorized' });
      if (preview) {
        const refused = await accept();
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal(refused.body.error, 'paper_unavailable');
        assert.equal(refused.body.message, 'paper_unavailable');
        assert.equal((await loadStore(db)).orders[0].shopAcceptance.status, 'pending');
        await assertFrozenLayout(db, order.id);
        await change(layout);
      }
      const accepted = await accept();
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      const after = await loadStore(db);
      assert.deepEqual(after.orderLineItems, before.orderLineItems);
      for (const key of ['totalMinor', 'payments', 'paymentAllocations', 'promiseBy'])
        assert.deepEqual(after.orders[0][key], before.orders[0][key]);
    });
}
