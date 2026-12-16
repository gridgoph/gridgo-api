import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { caller } from './fixtures/scheduling.js';
import { saveParityApi } from './fixtures/save-parity.js';

const deadline = '2026-10-19T10:00:00Z';
// Manila time. Each selection lasts 15 minutes, even across a calendar boundary.
for (const [scenario, offered, checkout, due, expired = false] of [
  ['before expiry with a deadline', '13:29', '13:43:59.999', deadline],
  ['at expiry with a deadline', '13:29', '13:44', deadline, true],
  ['across the dispatch cutoff for the offered finish', '13:29', '13:31'],
  ['across the shop and GRIDGO closing time', '16:59', '17:03'],
  ['across midnight', '23:59', '00:03'],
]) test(`HTTP checkout checks the held ready time ${scenario}`, { skip: !process.env.DATABASE_URL }, async t => {
  const db = createDatabase({ DATABASE_URL: process.env.DATABASE_URL }); t.after(() => db.close());
  await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  const initial = fixture(); initial.orders = []; initial.orderJobs = []; initial.orderLineItems = [];
  initial.settings.hubPickupEnabled = true;
  // Both close at 17:00. The 16:59 offer is still held at 17:03.
  initial.supplierProfiles[0].schedule = structuredClone(initial.settings.operatingHours.schedule);
  initial.catalogItems[1].active = false;
  Object.assign(initial.catalogItems[0], { turnaroundMode: 'override', turnaroundHours: 2, minimumTurnaroundHours: 1 });
  for (const [fileId, purpose, type] of [['art', 'artwork', 'application/pdf'], ['qr', 'payment_proof', 'image/png']]) initial.files.push({
    fileId, ownerId: 'client', purpose, state: 'ready', objectKey: `private/${fileId}`, originalFilename: fileId,
    declaredContentType: type, detectedContentType: type, size: 100, createdAt: AT,
    ...(purpose === 'artwork' ? { artworkCheck: { status: 'passed', checkedAt: AT } } : {}) });
  await db.transaction(() => saveStore(db, initial));
  const at = new Date(`2026-10-19T${offered}+08:00`).toISOString();
  const checkoutAt = Date.parse(`2026-10-${checkout < offered ? '20' : '19'}T${checkout}+08:00`);
  let match, cartId;
  await db.transaction(async () => {
    const store = await loadStore(db), call = caller(store, store.users.find(u => u.id === 'client'), at);
    match = (await call('POST', '/me/matches', { subcategoryCode: 'flyers', fulfillmentMode: 'pickup', deadline: due, units: 1 })).body;
    cartId = (await call('POST', '/me/carts', { fulfillmentMode: 'pickup' })).body.cart.id;
    await saveStore(db, store);
  });
  await db.transaction(async () => {
    // Keep the deadline case's late cart addition. For the other cases
    // bind the line before the boundary so only checkout crosses it.
    const addedAt = new Date(Date.parse(at) + (due ? 120000 : 30000)).toISOString();
    const store = await loadStore(db), call = caller(store, store.users.find(u => u.id === 'client'), addedAt);
    await call('POST', `/me/carts/${cartId}/lines`, { selectToken: match.listings[0].selectToken,
      matchRequestId: match.matchRequestId, quantity: 1, optionIds: [], artworkFileId: 'art',
      structuredSpec: { zebra: 'value', a: { zz: 1, b: 2 } } });
    await saveStore(db, store);
  });
  const api = await saveParityApi(t, false, { clockAt: checkoutAt });
  const path = `/me/carts/${cartId}`;
  const offeredTime = match.listings[0].readyBy;
  const read = await api('client', 'GET', path);
  assert.equal(read.status, 200);
  const { cart } = read.body;
  if (!expired) {
    assert.equal(cart.groups[0].readyBy, offeredTime);
    assert.equal(cart.lines[0].promiseBy, offeredTime);
  }
  const { status, body } = await api('client', 'POST', path + '/checkout',
    { payment: { method: 'qr_manual', proofFileId: 'qr', reference: 'PERSISTED' } });
  const { orders } = await loadStore(db);
  if (expired) {
    assert.equal(status, 409);
    assert.equal(body.error, 'deadline_not_met');
    assert.equal(orders.length, 0);
    return;
  }
  assert.equal(status, 201, JSON.stringify(body).slice(0, 300));
  assert.equal(body.order.readyBy, offeredTime);
  assert.equal(body.order.totalMinor, cart.clientQuote.totalMinor);
  assert.deepEqual(body.order.scheduling, match.listings[0].scheduling);
  assert.equal(orders[0].promiseBy, offeredTime);
});
